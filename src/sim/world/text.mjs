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

/* 文字段的框上沿：锚点不同纵向范围不同（GFX 经典字体左上角；GFX 自定义字体与 U8g2 基线；U8g2 还可以顶/底/中） */
function topOf(run) {
  const h = run.height;
  switch (run.anchor) {
    case 'top-left': return run.y;
    case 'top': return run.y + 1;
    case 'baseline': return run.y - (run.ascent ?? h);
    case 'bottom': return run.y - h;
    case 'center': return run.y - h / 2;
    default: return run.y;
  }
}

/* 阅读顺序：先按行（框的上沿）再按 x；同一行的段之间留一个空格 */
function joined(runs) {
  if (!runs.length) return '';
  if (runs.length === 1) return runs[0].text;
  const sorted = [...runs].sort((a, b) => topOf(a) - topOf(b) || a.x - b.x);
  const lines = [];
  let curLine = [sorted[0].text];
  let curTop = topOf(sorted[0]);
  for (let i = 1; i < sorted.length; i++) {
    const run = sorted[i];
    const y0 = topOf(run);
    if (Math.abs(curTop - y0) < Math.max(1, run.height / 2)) {
      curLine.push(run.text);
    } else {
      lines.push(curLine.join(' '));
      curLine = [run.text];
      curTop = y0;
    }
  }
  lines.push(curLine.join(' '));
  return lines.join('\n');
}

const publicRun = (run, devices = run.devices) => {
  if (run.cover === undefined && run.open === undefined) return { ...run, devices };
  const out = {};
  for (const k in run) {
    if (k !== 'open' && k !== 'cover') out[k] = run[k];
  }
  out.devices = devices;
  return out;
};

/* 文字框的每个整像素都落在某个擦除矩形里才算完全盖住 */
function covered(x0, x1, y0, y1, rects) {
  const startY = Math.floor(y0);
  const endY = Math.ceil(y1);
  const startX = Math.floor(x0);
  const endX = Math.ceil(x1);
  if (startY >= endY || startX >= endX) return true;
  const maxX = endX - 1;
  const maxY = endY - 1;
  /* 常见情形：单个 fillRect 整块盖住文字框，直接 O(1) 返回 */
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (startX >= r.x0 && maxX < r.x1 && startY >= r.y0 && maxY < r.y1) return true;
  }
  for (let y = startY; y < endY; y++) {
    let x = startX;
    while (x < endX) {
      let nextX = -1;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (y >= r.y0 && y < r.y1 && x >= r.x0 && x < r.x1) {
          const skip = Math.ceil(r.x1);
          if (skip > nextX) nextX = skip;
        }
      }
      if (nextX < 0) return false;
      x = nextX;
    }
  }
  return true;
}

export class TextScreens {
  surfaces = new Map();
  recent = [];
  draws = 0;
  listeners = [];

  recentHead = 0;

  constructor({ nowUs }) { this.nowUs = nowUs; }

  listen(fn) { this.listeners.push(fn); }

  emit(kind, data) { for (const fn of this.listeners) fn(kind, data); }

  surface(key, library) {
    let s = this.surfaces.get(key);
    if (!s) {
      const n = [...this.surfaces.values()].filter((x) => x.library === library).length + 1;
      s = { id: `${library}#${n}`, library, devices: [], buffered: false, drawn: [], shown: [], shownText: null, open: null };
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
      if (!s.buffered) s.shownText = null;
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
    if (!s.buffered) { s.shown = s.drawn; s.shownText = null; }
    this.emit('text-clear', { surface: s.id, library: s.library, devices: s.devices });
  }

  /* 实心矩形：盖住的文字段累计覆盖，完全盖住即从“已画”移除（直接绘制的面同时从“已显示”移除） */
  erase(key, library, rect, color) {
    const s = this.surface(key, library);
    if (!(rect.w > 0 && rect.h > 0)) return;
    if (color === 2 && s.buffered && library !== 'tft-espi') return;
    this.close(s);
    const bx0 = rect.x;
    const bx1 = rect.x + rect.w;
    const by0 = rect.y;
    const by1 = rect.y + rect.h;
    const box = { x0: bx0, x1: bx1, y0: by0, y1: by1 };
    const drawn = s.drawn;
    let write = 0;
    for (let i = 0; i < drawn.length; i++) {
      const run = drawn[i];
      const rx0 = run.x;
      const rx1 = rx0 + run.width;
      const ry0 = topOf(run);
      const ry1 = ry0 + run.height;
      if (!(rx0 < bx1 && bx0 < rx1 && ry0 < by1 && by0 < ry1)) {
        drawn[write++] = run;
        continue;
      }
      if (!run.cover) run.cover = [box];
      else run.cover.push(box);
      const inkY1 = run.anchor === 'baseline' ? Math.min(ry1, run.y + 1) : ry1;
      if (!covered(rx0, rx1, ry0, inkY1, run.cover)) drawn[write++] = run;
    }
    drawn.length = write;
    if (!s.buffered) { s.shown = drawn; s.shownText = null; }
  }

  flush(key, library) {
    const s = this.surface(key, library);
    s.buffered = true;
    this.close(s);
    s.shown = s.drawn.map((r) => ({ ...r }));
    const text = joined(s.shown);
    s.shownText = text;
    this.emit('text-shown', { surface: s.id, library: s.library, devices: s.devices, runs: s.shown.map((r) => publicRun(r)), text });
  }

  /* 仿真结束：还开着的段落定并发出 */
  finish() { for (const s of this.surfaces.values()) this.close(s); }

  /* MCU 重启：屏随 MCU 掉电，绘图面内容作废；对象（键）与编号保留，历史保留 */
  reset() { for (const s of this.surfaces.values()) { s.open = null; s.drawn = []; s.shown = []; s.shownText = null; } }

  place(s, fields) {
    const run = { ...fields, surface: s.id, library: s.library, devices: s.devices, us: Math.round(this.nowUs()) };
    this.draws++;
    this.overdraw(s, run);
    s.drawn.push(run);
    if (!s.buffered) { s.shown = s.drawn; s.shownText = null; }
    return run;
  }

  overdraw(s, run) {
    const bx0 = run.x;
    const bx1 = bx0 + run.width;
    const by0 = topOf(run);
    const by1 = by0 + run.height;
    const drawn = s.drawn;
    let write = 0;
    for (let i = 0; i < drawn.length; i++) {
      const r = drawn[i];
      if (r === run) { drawn[write++] = r; continue; }
      const rx0 = r.x;
      const ry0 = topOf(r);
      if (!(rx0 < bx1 && bx0 < rx0 + r.width && ry0 < by1 && by0 < ry0 + r.height)) {
        drawn[write++] = r;
      }
    }
    if (write !== drawn.length) {
      drawn.length = write;
      if (!s.buffered) { s.shown = drawn; s.shownText = null; }
    }
  }

  close(s, run = s.open) {
    if (!run) return;
    if (run === s.open) s.open = null;
    const out = publicRun(run, s.devices);
    this.recent.push(out);
    if (this.recent.length - this.recentHead > RECENT) {
      this.recent[this.recentHead++] = undefined;
      if (this.recentHead >= 64 && this.recentHead * 2 >= this.recent.length) {
        this.recent = this.recent.slice(this.recentHead);
        this.recentHead = 0;
      }
    }
    this.emit('text', out);
  }

  /** 可断言的视图：selector 为 null 是 MCU 上的全部文字，否则只看归属含该设备的绘图面。 */
  view(selector = null) {
    const surfaceViews = [];
    const shown = [];
    let combinedText = '';
    for (const s of this.surfaces.values()) {
      if (selector !== null && !s.devices.includes(selector)) continue;
      const sShown = new Array(s.shown.length);
      for (let i = 0; i < s.shown.length; i++) {
        const pr = publicRun(s.shown[i], s.devices);
        sShown[i] = pr;
        shown.push(pr);
      }
      const sDrawn = s.drawn === s.shown ? sShown : s.drawn.map((r) => publicRun(r, s.devices));
      const sText = s.shownText ?? (s.shownText = joined(s.shown));
      if (sText) combinedText = combinedText ? `${combinedText}\n${sText}` : sText;
      surfaceViews.push({
        surface: s.id, library: s.library, devices: s.devices, buffered: s.buffered,
        drawn: sDrawn, shown: sShown, text: sText,
      });
    }
    const recent = [];
    for (let i = this.recentHead; i < this.recent.length; i++) {
      const r = this.recent[i];
      if (selector === null || r.devices.includes(selector)) recent.push(r);
    }
    return {
      surfaces: surfaceViews,
      shown, text: combinedText,
      recent,
      draws: this.draws,
    };
  }
}
