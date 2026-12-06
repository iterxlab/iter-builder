/**
 * [INPUT]: 无依赖；时间与事件出口由调用方给（McuPort 的时钟、世界的事件汇）。
 * [OUTPUT]: 对外提供 TextScreens：图形库文字绘制事实（逐字符或整串）→ 文字段（文字 + 坐标 + 字号）、每块绘图面的“已画”与“已显示”快照、按选择器的可断言视图。
 * [POS]: sim/world 的文字层；与引擎无关，事实由固件替身经行协议送来（目前只有 ESP32 族：Adafruit_GFX::write、U8g2 的 DrawGlyph/DrawStr/DrawUTF8、TFT_eSPI 的画字虚函数）。
 *        绘图面 = 固件里的一个图形库对象（Adafruit_GFX 子类实例、u8g2_t）；它画在哪块屏上由“括号”里看到的总线流量决定：
 *        替身在库调用前后发括号，期间收到总线事务的设备就是这块面的屏（直接绘制的驱动在写字时、带缓冲的驱动在 display()/SendBuffer/NextPage 时）。
 *        带缓冲的面：清屏只清“已画”，刷新时“已画”整体成为“已显示”；直接绘制的面两者相同。新文字段压到旧文字段的框上时旧的被覆盖（重画分数）；
 *        实心矩形擦除（GFX/SPITFT fillRect、U8g2 DrawBox）按覆盖面积累计：文字框被完全盖住才移除，部分覆盖保留；单色缓冲面的颜色 2（反色/XOR）不算擦除。
 *        逐像素擦除（drawPixel、线、圆）与 TFT_eSPI 的矩形仍不在这一层，看不见。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const RECENT = 64;

/* 文字段的框：锚点不同纵向范围不同（GFX 经典字体左上角；GFX 自定义字体与 U8g2 基线；U8g2 还可以顶/底/中） */
function boxOf(run) {
  const h = run.height;
  let top;
  switch (run.anchor) {
    case 'top-left': top = run.y; break;
    case 'top': top = run.y + 1; break;
    case 'baseline': top = run.y - (run.ascent ?? h); break;
    case 'bottom': top = run.y - h; break;
    case 'center': top = run.y - h / 2; break;
    default: top = run.y; break;
  }
  return { x0: run.x, x1: run.x + run.width, y0: top, y1: top + h };
}
const overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/* 阅读顺序：先按行（框的上沿）再按 x；同一行的段之间留一个空格 */
function joined(runs) {
  const sorted = [...runs].sort((a, b) => boxOf(a).y0 - boxOf(b).y0 || a.x - b.x);
  const lines = [];
  for (const run of sorted) {
    const line = lines.at(-1);
    if (line && Math.abs(boxOf(line[0]).y0 - boxOf(run).y0) < Math.max(1, run.height / 2)) line.push(run); else lines.push([run]);
  }
  return lines.map((l) => l.map((r) => r.text).join(' ')).join('\n');
}

const publicRun = ({ open, cover, ...run }) => run;

/* 判定“盖住”的范围：基线锚点的字形在基线及其上方，下伸部空白不要求被盖（数字与大写字母没有下伸笔画） */
function inkBox(run, box) {
  return run.anchor === 'baseline' ? { ...box, y1: Math.min(box.y1, run.y + 1) } : box;
}

/* 文字框的每个整像素都落在某个擦除矩形里才算完全盖住 */
function covered(box, rects) {
  for (let y = Math.floor(box.y0); y < Math.ceil(box.y1); y++)
    for (let x = Math.floor(box.x0); x < Math.ceil(box.x1); x++)
      if (!rects.some((r) => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1)) return false;
  return true;
}

export class TextScreens {
  surfaces = new Map();
  recent = [];
  draws = 0;
  listeners = [];

  constructor({ nowUs }) { this.nowUs = nowUs; }

  listen(fn) { this.listeners.push(fn); }

  emit(kind, data) { for (const fn of this.listeners) fn(kind, data); }

  surface(key, library) {
    let s = this.surfaces.get(key);
    if (!s) {
      const n = [...this.surfaces.values()].filter((x) => x.library === library).length + 1;
      s = { id: `${library}#${n}`, library, devices: [], buffered: false, drawn: [], shown: [], open: null };
      this.surfaces.set(key, s);
    }
    return s;
  }

  /* 括号里看到的设备：非空才更新归属（缓冲驱动写字时没有总线流量，不能把归属清掉） */
  bind(key, library, devices) {
    if (!devices.length) return;
    const s = this.surface(key, library);
    s.devices = [...new Set(devices)].sort();
  }

  markBuffered(key, library) { this.surface(key, library).buffered = true; }

  /* 一个字形：能接上当前段（同一行、同字号、同颜色、紧接上一个字形的末尾）就追加，否则另起一段 */
  glyph(key, library, g) {
    const s = this.surface(key, library);
    const run = s.open;
    const same = run && !g.dir && !run.dir && run.y === g.y && run.height === g.height && run.scale[0] === g.scale[0] && run.scale[1] === g.scale[1] && run.anchor === g.anchor && run.color === g.color && run.x + run.width === g.x;
    if (same) {
      run.text += g.text; run.width += g.width;
      this.overdraw(s, run);
      return;
    }
    this.close(s);
    s.open = this.place(s, { ...g });
  }

  /* 整串（U8g2 DrawStr/DrawUTF8）：自成一段 */
  string(key, library, g) {
    const s = this.surface(key, library);
    this.close(s);
    this.close(s, this.place(s, { ...g }));
  }

  /* 换行结束当前段 */
  newline(key, library) { this.close(this.surface(key, library)); }

  clear(key, library) {
    const s = this.surface(key, library);
    this.close(s);
    s.drawn = [];
    if (!s.buffered) s.shown = s.drawn;
    this.emit('text-clear', { surface: s.id, library: s.library, devices: s.devices });
  }

  /* 实心矩形：盖住的文字段累计覆盖，完全盖住即从“已画”移除（直接绘制的面同时从“已显示”移除） */
  erase(key, library, rect, color) {
    const s = this.surface(key, library);
    if (!(rect.w > 0 && rect.h > 0)) return;
    if (color === 2 && s.buffered && library !== 'tft-espi') return;
    this.close(s);
    const box = { x0: rect.x, x1: rect.x + rect.w, y0: rect.y, y1: rect.y + rect.h };
    s.drawn = s.drawn.filter((run) => {
      const b = boxOf(run);
      if (!overlaps(b, box)) return true;
      run.cover = [...(run.cover ?? []), box];
      return !covered(inkBox(run, b), run.cover);
    });
    if (!s.buffered) s.shown = s.drawn;
  }

  flush(key, library) {
    const s = this.surface(key, library);
    s.buffered = true;
    this.close(s);
    s.shown = s.drawn.map((r) => ({ ...r }));
    this.emit('text-shown', { surface: s.id, library: s.library, devices: s.devices, runs: s.shown.map(publicRun), text: joined(s.shown) });
  }

  /* 仿真结束：还开着的段落定并发出 */
  finish() { for (const s of this.surfaces.values()) this.close(s); }

  /* MCU 重启：屏随 MCU 掉电，绘图面内容作废；对象（键）与编号保留，历史保留 */
  reset() { for (const s of this.surfaces.values()) { s.open = null; s.drawn = []; s.shown = []; } }

  place(s, fields) {
    const run = { ...fields, surface: s.id, library: s.library, devices: s.devices, us: Math.round(this.nowUs()) };
    this.draws++;
    this.overdraw(s, run);
    s.drawn.push(run);
    if (!s.buffered) s.shown = s.drawn;
    return run;
  }

  overdraw(s, run) {
    const box = boxOf(run);
    s.drawn = s.drawn.filter((r) => r === run || !overlaps(boxOf(r), box));
    if (!s.buffered) s.shown = s.drawn;
  }

  close(s, run = s.open) {
    if (!run) return;
    if (run === s.open) s.open = null;
    const out = publicRun({ ...run, devices: s.devices });
    this.recent.push(out);
    if (this.recent.length > RECENT) this.recent.shift();
    this.emit('text', out);
  }

  /** 可断言的视图：selector 为 null 是 MCU 上的全部文字，否则只看归属含该设备的绘图面。 */
  view(selector = null) {
    const surfaces = [...this.surfaces.values()].filter((s) => selector === null || s.devices.includes(selector));
    const shown = surfaces.flatMap((s) => s.shown.map((r) => publicRun({ ...r, devices: s.devices })));
    return {
      surfaces: surfaces.map((s) => ({
        surface: s.id, library: s.library, devices: s.devices, buffered: s.buffered,
        drawn: s.drawn.map((r) => publicRun({ ...r, devices: s.devices })), shown: s.shown.map((r) => publicRun({ ...r, devices: s.devices })), text: joined(s.shown),
      })),
      /* 每块面各自按阅读顺序拼接，面与面之间换行（不同屏的坐标不能混排） */
      shown, text: surfaces.map((s) => joined(s.shown)).filter(Boolean).join('\n'),
      recent: this.recent.filter((r) => selector === null || r.devices.includes(selector)),
      draws: this.draws,
    };
  }
}
