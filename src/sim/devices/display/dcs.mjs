/**
 * [INPUT]: 依赖 ../define 的 dcSpi、int、oneOf，../../world/frame；命令集依据 MIPI DCS 与各控制器公开数据手册：Sitronix ST7789（V1.0）、ST7735（V1.2）、ST7735S（V1.1），
 *          st7789 的 chips 逐条核对过 ST7789V（Version 1.3, 2014/03）与 ST7789V3（Version 0.1, 2020/08）：两份 §9 命令表只差 V3 的 D6h GATESEL（面板栅极选择，不影响显存），
 *          建模子集（SWRESET/SLPIN/SLPOUT/INVOFF/INVON/DISPOFF/DISPON/CASET/RASET/RAMWR/MADCTL/COLMOD）的参数、上电 / H/W / S/W Reset 默认值、240x320 显存、四线 SPI 的 03h/05h/06h 格式相同；
 *          ILITEK ILI9341（V1.11）、ILI9488（V1.00），GalaxyCore GC9A01（V1.0），Sitronix ST7789V2（V1.0）、ST7796S（V1.0）。
 * [OUTPUT]: 提供 st7789、ili9341、st7735、st7735s、gc9a01、ili9488、st7796s 定义。i80 复用 dcsDevice 定义并口专用的写窗和翻屏。
 * [POS]: sim/devices/display 的彩屏；七款控制器共用一个 DCS 模型，差异是 CHIPS 里的一行数据（GM 引脚可选的显存几何、默认面板、默认安装方向、四线 SPI 可用的像素格式、COLMOD 复位值、软件复位保留的寄存器）。
 *        显存按物理坐标存 RGB565 大端，帧即显存里面板对应的窗口，面板窗口必须落在显存内（checkParams 在电路加载时拒绝）；12 位与 3 位输入按位复制展开（RGBSET 查找表不建模），18 位取每色高位；
 *        手册四线 SPI 章节不列的 COLMOD 不写显存，越出显存的地址丢弃；MADCTL 先交换行列再镜像物理 X/Y；反色、BGR、休眠作为状态报告，不改写像素数据。
 *        复位分两种：RESX 与上电回到上电默认值；SWRESET 按各手册命令默认值表的 S/W Reset 行，MADCTL/COLMOD 标 No Change 的芯片保留二者，窗口终点随保留的 MV 取值。
 *        帧事件带面板开关：on（显示开且不在休眠）、sleep、inverted。
 *        帧像素编码按显存变更缓存；寄存器/显示开关变化不重建像素，返回独立帧对象。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { encodeFrame, framePublisher } from '../../world/frame.mjs';
import { dcSpi, int, oneOf, observe } from '../define.mjs';

const SWRESET = 0x01;
const RAMWR = 0x2c;
const MV = 0x20;
const be16 = (a, i) => (a[i] << 8) | a[i + 1];

/* 每款控制器一行：ram = GM 引脚可选的显存几何（第一项是手册复位表的默认值），panel = 默认面板尺寸，
   mount = 常见模组的默认面板安装方向（缺省 normal；ILI9341、GC9A01 圆形屏与 ST7796S 常见模组显存 X 轴相对面板镜像，
   对应各主流库初始化 MADCTL=0x48 即 MX=1、BGR=1 正向显示；ILI9488 保持 normal），
   formats = 四线 SPI 章节列出的 COLMOD 低 3 位，colmod = 复位值（只定义 MCU 格式位的芯片是 06h），
   swKeeps = SWRESET 后保留的寄存器（MADCTL、COLMOD 默认值表 S/W Reset 行写 No Change 的芯片保留，ILI9488 写 00h/06h 不保留） */
const NO_CHANGE = ['madctl', 'colmod'];
const CHIPS = {
  st7789: { chips: ['ST7789V', 'ST7789V2', 'ST7789V3'], ram: ['240x320'], panel: [240, 320], formats: [3, 5, 6], colmod: 0x66, swKeeps: NO_CHANGE },
  ili9341: { chips: ['ILI9341'], ram: ['240x320'], panel: [240, 320], mount: 'flip-x', formats: [5, 6], colmod: 0x66, swKeeps: NO_CHANGE },
  st7735: { chips: ['ST7735'], ram: ['128x160', '132x162'], panel: [128, 160], formats: [3, 5, 6], colmod: 0x06, swKeeps: NO_CHANGE },
  st7735s: { chips: ['ST7735S'], ram: ['128x160', '132x132', '132x162'], panel: [128, 160], formats: [3, 5, 6], colmod: 0x06, swKeeps: NO_CHANGE },
  gc9a01: { chips: ['GC9A01'], ram: ['240x240'], panel: [240, 240], mount: 'flip-x', formats: [3, 5, 6], colmod: 0x66, swKeeps: NO_CHANGE },
  ili9488: { chips: ['ILI9488'], ram: ['320x480'], panel: [320, 480], formats: [1, 5, 6], colmod: 0x06, swKeeps: [] },
  st7796s: { chips: ['ST7796', 'ST7796S'], ram: ['320x480'], panel: [320, 480], mount: 'flip-x', formats: [3, 5, 6], colmod: 0x66, swKeeps: NO_CHANGE },
};

/* 复位后的寄存器：kept 是软件复位保留的项；CASET/RASET 终点按 MV 取显存的列数/行数（各手册 S/W Reset 行 “MV=1 时 XE = 行数 - 1”） */
const freshRegs = (ramW, ramH, colmod, kept = {}) => {
  const r = { on: false, sleep: true, inverted: false, madctl: 0, colmod, ...kept };
  const [cols, rows] = r.madctl & MV ? [ramH, ramW] : [ramW, ramH];
  return { ...r, colStart: 0, colEnd: cols - 1, rowStart: 0, rowEnd: rows - 1, col: 0, row: 0 };
};
const ramSize = (ram) => ram.split('x').map(Number);

/* 命令表：n = 参数字节数；无参数命令在命令字节到达时立即生效 */
const COMMANDS = {
  0x10: { n: 0, run: (r) => { r.sleep = true; } },
  0x11: { n: 0, run: (r) => { r.sleep = false; } },
  0x20: { n: 0, run: (r) => { r.inverted = false; } },
  0x21: { n: 0, run: (r) => { r.inverted = true; } },
  0x28: { n: 0, run: (r) => { r.on = false; } },
  0x29: { n: 0, run: (r) => { r.on = true; } },
  0x2a: { n: 4, run: (r, a) => { r.colStart = be16(a, 0); r.colEnd = be16(a, 2); r.col = r.colStart; } },
  0x2b: { n: 4, run: (r, a) => { r.rowStart = be16(a, 0); r.rowEnd = be16(a, 2); r.row = r.rowStart; } },
  0x36: { n: 1, run: (r, a) => { r.madctl = a[0]; } },
  0x3a: { n: 1, run: (r, a) => { r.colmod = a[0]; } },
};

const CMD_TABLE = new Array(256).fill(null);
for (const [op, def] of Object.entries(COMMANDS)) CMD_TABLE[Number(op)] = def;
const EMPTY_ARGS = [];

/* COLMOD 低 3 位 = MCU 接口像素格式：bytes 个字节拼成一组像素，统一折算成 RGB565。
   ILI9488 4.7.2 把 16 位（DBI 101）列为四线 SPI 可用格式但没画时序图，字节顺序取同手册 4.7.3.1 图 110（先 R5G3，后 G3B5），与其余芯片的 16 位一致 */
const rgb565 = (r5, g6, b5) => (r5 << 11) | (g6 << 5) | b5;
const from444 = (r, g, b) => rgb565((r << 1) | (r >> 3), (g << 2) | (g >> 2), (b << 1) | (b >> 3));
const from111 = (bits) => rgb565(bits & 4 ? 0x1f : 0, bits & 2 ? 0x3f : 0, bits & 1 ? 0x1f : 0);

function copyRow(out, ram, y, width, ramW, ramH, xOffset, yOffset, flipX, flipY) {
  const memY = flipY ? ramH - 1 - (y + yOffset) : y + yOffset;
  const toRow = y * width * 2;
  if (!flipX) {
    const fromRow = (memY * ramW + xOffset) * 2;
    out.set(ram.subarray(fromRow, fromRow + width * 2), toRow);
    return;
  }
  let from = (memY * ramW + (ramW - 1 - xOffset)) * 2;
  let to = toRow;
  for (let x = 0; x < width; x++) {
    out[to++] = ram[from];
    out[to++] = ram[from + 1];
    from -= 2;
  }
}

export function dcsDevice(type, chip) {
  const [panelW, panelH] = chip.panel;
  return {
    type, chips: chip.chips, needs: ['spi'], pins: ['mosi', 'sck', 'dc'], optionalPins: ['cs', 'rst'],
    observations: observe({boolean: 'on sleep inverted bgr', number: 'madctl colmod pixelBytes frames frame.width frame.height', object: 'frame', string: 'frame.format frame.sha256 frame.data'}, {pixelBytes: 'bytes'}),
    params: {
      width: int(1, Math.max(320, panelW), panelW), height: int(1, 480, panelH), xOffset: int(0, 319, 0), yOffset: int(0, 479, 0),
      mount: oneOf(['normal', 'flip-x', 'flip-y', 'flip-xy'], chip.mount ?? 'normal'), ram: oneOf(chip.ram, chip.ram[0]),
    },
    /* 面板是显存里的一个窗口：越出显存的面板行列没有存储单元可读 */
    checkParams({ width, height, xOffset, yOffset, ram }) {
      const [ramW, ramH] = ramSize(ram);
      if (width + xOffset > ramW || height + yOffset > ramH) return `panel ${width}x${height} at offset ${xOffset},${yOffset} does not fit the ${ram} frame memory (needs width + xOffset <= ${ramW} and height + yOffset <= ${ramH})`;
      return null;
    },
    create(io) {
      const { width, height, xOffset, yOffset } = io.params; const [ramW, ramH] = ramSize(io.params.ram);
      const ram = new Uint8Array(ramW * ramH * 2);
      let formatMask = 0;
      for (const f of chip.formats) formatMask |= 1 << f;
      let cachedFrame = null;
      const registers = (kept) => freshRegs(chip.zeroWindow ? 1 : ramW, chip.zeroWindow ? 1 : ramH, chip.colmod, kept);
      let r = registers(); let cmd = -1; const args = [];
      let pLen = 0; let p0 = 0; let p1 = 0; let bytesIn = 0;
      /* MADCTL：MV 先交换行列（列计数器走物理 Y），MX 再镜像物理 X、MY 镜像物理 Y；依据各手册的“MADCTL 写方向”图 */
      const putBytes = (hi, lo) => {
        const madctl = r.madctl;
        // ILI9481 §8.2.19/25、SSD1963 §9.18/24 的 MV 切换窗口内先行或先列，B1:B0 单独翻转显示。
        const swap = !chip.windowOrder && (madctl & MV);
        let x = swap ? r.row : r.col;
        let y = swap ? r.col : r.row;
        if (chip.windowOrder && (r.row > r.rowEnd || r.col > r.colEnd)) return;
        if (madctl & 0x40) x = (chip.windowOrder ? r.colEnd + r.colStart : ramW - 1) - x;
        if (madctl & 0x80) y = (chip.windowOrder ? r.rowEnd + r.rowStart : ramH - 1) - y;
        if (x >= 0 && y >= 0 && x < ramW && y < ramH) {
          const at = (y * ramW + x) * 2;
          if (ram[at] !== hi || ram[at + 1] !== lo) { ram[at] = hi; ram[at + 1] = lo; cachedFrame = null; }
        }
        if (chip.windowOrder && (madctl & MV)) {
          if (++r.row > r.rowEnd) { r.row = r.rowStart; r.col++; }
        } else if (++r.col > r.colEnd) {
          r.col = r.colStart;
          if (++r.row > r.rowEnd && !chip.windowOrder) r.row = r.rowStart;
        }
        bytesIn += 2;
        io.mark();
      };
      const put = (word) => putBytes(word >> 8, word & 0xff);
      const pixelByte = (b) => {
        const code = r.colmod & 7;
        if (!(formatMask & (1 << code))) return;
        if (code === 5) {
          if (pLen === 0) { p0 = b; pLen = 1; return; }
          pLen = 0;
          putBytes(p0, b);
          return;
        }
        if (code === 6) {
          if (pLen === 0) { p0 = b; pLen = 1; return; }
          if (pLen === 1) { p1 = b; pLen = 2; return; }
          pLen = 0;
          put(rgb565(p0 >> 3, p1 >> 2, b >> 3));
          return;
        }
        if (code === 3) {
          if (pLen === 0) { p0 = b; pLen = 1; return; }
          if (pLen === 1) { p1 = b; pLen = 2; return; }
          pLen = 0;
          put(from444(p0 >> 4, p0 & 15, p1 >> 4));
          put(from444(p1 & 15, b >> 4, b & 15));
          return;
        }
        if (code === 1) {
          put(from111(b >> 3));
          put(from111(b));
        }
      };
      /* keep = 软件复位保留的寄存器名；RESX 与上电不保留任何寄存器 */
      const reset = (keep = []) => {
        r = registers(Object.fromEntries(keep.map((k) => [k, r[k]])));
        if (chip.windowOrder) cachedFrame = null;
        cmd = -1; args.length = 0; pLen = 0;
      };
      const command = (b) => {
        cmd = b; args.length = 0; pLen = 0;
        if (b === SWRESET) { reset(chip.swKeeps); io.mark(); return; }
        if (b === RAMWR) { r.col = r.colStart; r.row = r.rowStart; return; }
        if (chip.windowOrder && b === 0x3c) { cmd = RAMWR; return; }
        const op = CMD_TABLE[b];
        if (op && op.n === 0) { op.run(r, EMPTY_ARGS); io.mark(); }
      };
      const data = (b) => {
        if (cmd === RAMWR) { pixelByte(b); return; }
        if (cmd < 0) return;
        const op = CMD_TABLE[cmd];
        if (!op || op.n === 0) return;
        args.push(b);
        if (args.length === op.n) {
          if (chip.windowOrder && cmd === 0x36) { cachedFrame = null; io.mark(); }
          op.run(r, args); args.length = 0;
        }
      };
      dcSpi(io, { command, data, reset: () => reset() });
      /* mount：显存原点相对面板的安装方向，由模组焊接决定（如 Adafruit 2.0" 模组是 flip-xy），不是固件能改的事实 */
      const flipX = /x/.test(io.params.mount.replace('flip-', '')); const flipY = /y/.test(io.params.mount.replace('flip-', ''));
      const directRam = !chip.windowOrder && !flipX && !flipY && xOffset === 0 && yOffset === 0 && width === ramW && height === ramH;
      const frameOut = directRam ? null : new Uint8Array(width * height * 2);
      const buildFrame = () => {
        if (cachedFrame === null) {
          let bytes;
          if (directRam) {
            bytes = ram;
          } else {
            bytes = frameOut;
            const mirroredX = flipX !== Boolean(chip.windowOrder && (r.madctl & 2));
            const mirroredY = flipY !== Boolean(chip.windowOrder && (r.madctl & 1));
            for (let y = 0; y < height; y++) copyRow(bytes, ram, y, width, ramW, ramH, xOffset, yOffset, mirroredX, mirroredY);
          }
          cachedFrame = encodeFrame({ format: 'rgb565be', width, height, bytes });
        }
        return { ...cachedFrame };
      };
      /* 面板开关随帧发布：on = 显示开（DISPON）且不在休眠（SLPOUT 之后），sleep / inverted / bgr 与 state 同源 */
      const frames = framePublisher(buildFrame, () => ({ on: r.on && !r.sleep, sleep: r.sleep, inverted: r.inverted, bgr: Boolean(r.madctl & 8) }));
      return {
        state: () => ({ on: r.on, sleep: r.sleep, inverted: r.inverted, bgr: Boolean(r.madctl & 8), madctl: r.madctl, colmod: r.colmod, pixelBytes: bytesIn, frames: frames.count(), frame: frames.current() }),
        publish: frames.publish,
        power: (on) => { if (!on) { reset(); ram.fill(0); cachedFrame = null; } },
      };
    },
  };
}

export const st7789 = dcsDevice('st7789', CHIPS.st7789);
export const ili9341 = dcsDevice('ili9341', CHIPS.ili9341);
export const st7735 = dcsDevice('st7735', CHIPS.st7735);
export const st7735s = dcsDevice('st7735s', CHIPS.st7735s);
export const gc9a01 = dcsDevice('gc9a01', CHIPS.gc9a01);
export const ili9488 = dcsDevice('ili9488', CHIPS.ili9488);
export const st7796s = dcsDevice('st7796s', CHIPS.st7796s);
