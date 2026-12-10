/**
 * [INPUT]: 依赖 ../define 的 address、int、dcSpi，../../world/frame 的 encodeFrame/framePublisher；命令集依据公开数据手册：
 *          Solomon SSD1306（Rev 1.1, Apr 2008，§9/§10 命令表）、SSD1312（Rev 1.0/1.1，128×64 命令表与 COM0→COM63 正立扫描）、SSD1315（Rev 1.1, Apr 2017，Appendix IV 命令表）、SSD1309（Rev 1.1, Jul 2011，§9 命令表），Sino Wealth SH1106。
 * [OUTPUT]: 对外提供 ssd1306、ssd1306Spi、ssd1312、ssd1312Spi、ssd1315、ssd1315Spi、ssd1309、ssd1309Spi、sh1106、sh1106Spi 设备定义（chips = 逐条对照过命令表的芯片型号）。
 * [POS]: sim/devices/display 的单色 OLED；控制器差异是数据（参数表、显存宽、默认列偏移、寻址模式、列到头是否回绕、列地址位宽、COM 正立极性 uprightComFlip、命令表），I2C 与 SPI 只是同一模型的两种接线。
 *        帧是显存内容；显示开关 / 反色 / 全亮是面板状态，随帧事件一起发布（frame.data.on / inverted / allOn），不改写像素。
 *        面板是显存里的一个窗口：SSD13xx 显存固定 128 列（四份手册 GDDRAM 128 x 64 位），SH1106 132 列；xOffset 是 A1 时面板最左列对应的 RAM 列（模组接线，0.42" 72x40 = 28、0.49" 64x32 = 32）。
 *        SSD13xx 的命令表完整列出：表外操作码（手册“Patterns other than those given in the Command Table are prohibited”）与有显示效果但不渲染的命令
 *        （连续滚动 2Fh、SSD1312/SSD1315 的淡出/闪烁 23h、放大 D6h、内容滚动 2Ch/2Dh 及 SSD1312 的 SEG-Page 扩展寻址 20h 09h）计 unmodeled 并发事件；SH1106 的命令表没有逐条列出，不做这项判定。
 *        SSD1309 没有电荷泵命令 8Dh（外接 VCC），收到时计 unmodeled，后一字节按命令解码；FDh 命令锁按手册挡住除 FDh 以外的命令与显存写。
 *        像素与编码只在显存或面板映射变化后重建；每次读取返回独立帧对象，调用者修改不污染缓存。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { encodeFrame, framePublisher } from '../../world/frame.mjs';
import { address, dcSpi, int, observe } from '../define.mjs';

/* 三款 SSD13xx 的命令表（操作码 → 参数字节数）：SSD1306 Rev 1.1 §9；SSD1315 在其上加 23h/ADh/D6h/2Ch/2Dh，29h/2Ah 多两个列地址参数；
   SSD1309 没有 8Dh，加 DCh（GPIO）/FDh（命令锁），26h/27h/29h/2Ah/2Ch/2Dh 都是 7 个参数 */
const range = (lo, hi, n = 0) => Object.fromEntries(Array.from({ length: hi - lo + 1 }, (_, i) => [lo + i, n]));
const SSD1306_TABLE = {
  ...range(0x00, 0x1f), 0x20: 1, 0x21: 2, 0x22: 2, 0x26: 6, 0x27: 6, 0x29: 5, 0x2a: 5, 0x2e: 0, 0x2f: 0, ...range(0x40, 0x7f),
  0x81: 1, 0x8d: 1, 0xa0: 0, 0xa1: 0, 0xa3: 2, 0xa4: 0, 0xa5: 0, 0xa6: 0, 0xa7: 0, 0xa8: 1, 0xae: 0, 0xaf: 0, ...range(0xb0, 0xb7),
  0xc0: 0, 0xc8: 0, 0xd3: 1, 0xd5: 1, 0xd9: 1, 0xda: 1, 0xdb: 1, 0xe3: 0,
};
const { 0x18: _a, 0x19: _b, 0x1a: _c, 0x1b: _d, 0x1c: _e, 0x1d: _f, 0x1e: _g, 0x1f: _h, ...SSD1315_BASE } = SSD1306_TABLE; // SSD1315 只列 10h~17h
const SSD1315_TABLE = { ...SSD1315_BASE, 0x23: 1, 0x29: 7, 0x2a: 7, 0x2c: 6, 0x2d: 6, 0xad: 1, 0xd6: 1 };
/* SSD1312：保留 00h~1Fh 列地址、标准 Page/Horizontal/Vertical 寻址及 IREF(ADh)/淡出(23h)/放大(D6h)/内容滚动(2Ch/2Dh) 命令表 */
const SSD1312_TABLE = { ...SSD1306_TABLE, 0x23: 1, 0x2c: 6, 0x2d: 6, 0xad: 1, 0xd6: 1 };
const { 0x8d: _noPump, ...SSD1309_BASE } = SSD1306_TABLE;
const SSD1309_TABLE = { ...SSD1309_BASE, 0x26: 7, 0x27: 7, 0x29: 7, 0x2a: 7, 0x2c: 7, 0x2d: 7, 0xdc: 1, 0xfd: 1 };
const argCounts = (table) => Object.fromEntries(Object.entries(table).filter(([, n]) => n > 0));

/* 有显示效果、这里不渲染的命令：返回原因则计 unmodeled */
const SCROLL = { 0x2f: () => 'continuous scroll (2Fh) is not rendered; the frame shows RAM unscrolled' };
const SSD1315_EFFECTS = {
  ...SCROLL,
  0x23: ([a]) => (a & 0x30 ? 'fade-out / blinking (23h) is not rendered' : null),
  0xd6: ([a]) => (a & 1 ? 'zoom-in (D6h) is not rendered' : null),
  0x2c: () => 'content scroll (2Ch) is not rendered; RAM is not shifted',
  0x2d: () => 'content scroll (2Dh) is not rendered; RAM is not shifted',
};
const SSD1312_EFFECTS = {
  ...SSD1315_EFFECTS,
  0x20: ([m]) => (m === 0 || m === 1 || m === 2 ? null : `extended memory addressing mode 0x${m.toString(16).padStart(2, '0')} (20h) is not modeled`),
};
const SSD1309_EFFECTS = {
  ...SCROLL,
  0x2c: () => 'content scroll (2Ch) is not rendered; RAM is not shifted',
  0x2d: () => 'content scroll (2Dh) is not rendered; RAM is not shifted',
};

const CONTROLLERS = {
  ssd1306: { chips: ['SSD1306'], ramWidth: 128, xOffset: 0, wrapColumn: true, modes: true, colMask: 0x7f, uprightComFlip: true, argCount: argCounts(SSD1306_TABLE), table: SSD1306_TABLE, effects: SCROLL },
  ssd1312: { chips: ['SSD1312'], ramWidth: 128, xOffset: 0, wrapColumn: true, modes: true, strictModes: true, colMask: 0x7f, uprightComFlip: false, argCount: argCounts(SSD1312_TABLE), table: SSD1312_TABLE, effects: SSD1312_EFFECTS },
  ssd1315: { chips: ['SSD1315'], ramWidth: 128, xOffset: 0, wrapColumn: true, modes: true, colMask: 0x7f, uprightComFlip: true, argCount: argCounts(SSD1315_TABLE), table: SSD1315_TABLE, effects: SSD1315_EFFECTS },
  ssd1309: { chips: ['SSD1309'], ramWidth: 128, xOffset: 0, wrapColumn: true, modes: true, colMask: 0xff, uprightComFlip: true, argCount: argCounts(SSD1309_TABLE), table: SSD1309_TABLE, effects: SSD1309_EFFECTS, lock: 0xfd },
  sh1106: {
    chips: ['SH1106'], ramWidth: 132, xOffset: 2, wrapColumn: false, modes: false, colMask: 0x7f, uprightComFlip: true, table: null, effects: {},
    argCount: { 0x81: 1, 0xa8: 1, 0xad: 1, 0xd3: 1, 0xd5: 1, 0xd9: 1, 0xda: 1, 0xdb: 1 },
  },
};
for (const k of Object.values(CONTROLLERS)) {
  const argc = new Uint8Array(256);
  for (const [op, n] of Object.entries(k.argCount)) argc[Number(op)] = n;
  k.argCountLut = argc;
  if (k.table) {
    const valid = new Uint8Array(256);
    for (const op of Object.keys(k.table)) valid[Number(op)] = 1;
    k.validLut = valid;
  } else {
    k.validLut = null;
  }
}
const EMPTY_ARGS = [];
const MODE = { HORIZONTAL: 0, VERTICAL: 1, PAGE: 2 };

/* 复位值按手册命令表：列窗口到显存最后一列（SSD13xx RESET = 127d）、页窗口 0..7（RESET = 7d）；
   muxRatio 默认按面板物理高度（128×64 为 63 = 3Fh，128×32 为 31 = 1Fh）；comPins 默认按面板玻璃接线（height > 32 为 Alternative 12h，否则 Sequential 02h） */
function freshRegisters(ramWidth, height) {
  return {
    col: 0, page: 0, colStart: 0, colEnd: ramWidth - 1, pageStart: 0, pageEnd: 7, mode: MODE.PAGE,
    contrast: 0x7f, on: false, inverted: false, allOn: false, remap: false, comFlip: false,
    startLine: 0, offset: 0, scrolling: false, muxRatio: height - 1, comPins: height > 32 ? 0x12 : 0x02,
  };
}

/* 命令表：[低, 高, 动作]，按操作码范围命中；控制器差异只在 argCount 决定吞几个参数 */
const COMMANDS = [
  [0x00, 0x0f, (r, c) => { r.col = (r.col & 0xf0) | (c & 0x0f); }],
  [0x10, 0x1f, (r, c) => { r.col = (r.col & 0x0f) | ((c & 0x0f) << 4); }],
  [0x20, 0x20, (r, c, [m], k) => {
    if (!k.modes) return;
    if (k.strictModes) {
      if (m === MODE.HORIZONTAL || m === MODE.VERTICAL || m === MODE.PAGE) r.mode = m;
    } else {
      r.mode = m & 3;
    }
  }],
  [0x21, 0x21, (r, c, [a, b], k) => { r.colStart = a & k.colMask; r.colEnd = b & k.colMask; r.col = r.colStart; }],
  [0x22, 0x22, (r, c, [a, b]) => { r.pageStart = a & 7; r.pageEnd = b & 7; r.page = r.pageStart; }],
  [0x2e, 0x2e, (r) => { r.scrolling = false; }],
  [0x2f, 0x2f, (r) => { r.scrolling = true; }],
  [0x40, 0x7f, (r, c) => { r.startLine = c & 0x3f; }],
  [0x81, 0x81, (r, c, [v]) => { r.contrast = v; }],
  [0xa0, 0xa1, (r, c) => { r.remap = Boolean(c & 1); }],
  [0xa4, 0xa5, (r, c) => { r.allOn = Boolean(c & 1); }],
  [0xa6, 0xa7, (r, c) => { r.inverted = Boolean(c & 1); }],
  [0xa8, 0xa8, (r, c, [v]) => { const m = v & 0x3f; if (m >= 15) r.muxRatio = m; }],
  [0xae, 0xaf, (r, c) => { r.on = Boolean(c & 1); }],
  [0xb0, 0xb7, (r, c) => { r.page = c & 7; }],
  [0xc0, 0xcf, (r, c) => { r.comFlip = Boolean(c & 8); }],
  [0xd3, 0xd3, (r, c, [v]) => { r.offset = v & 0x3f; }],
  [0xda, 0xda, (r, c, [v]) => { r.comPins = (v & 0x30) | 0x02; }],
];

const CMD_TABLE = new Array(256).fill(null);
for (const [lo, hi, fn] of COMMANDS) {
  for (let op = lo; op <= hi; op++) CMD_TABLE[op] = fn;
}

function advance(r, k) {
  if (r.mode === MODE.VERTICAL) {
    if (++r.page > r.pageEnd) { r.page = r.pageStart; if (++r.col > r.colEnd) r.col = r.colStart; }
    return;
  }
  if (++r.col <= r.colEnd) return;
  if (!k.wrapColumn) { r.col = r.colEnd; return; }
  r.col = r.colStart;
  if (r.mode === MODE.HORIZONTAL && ++r.page > r.pageEnd) r.page = r.pageStart;
}

function createOled(io, kind) {
  const k = CONTROLLERS[kind]; const { width, height } = io.params;
  const xOffset = io.params.xOffset ?? k.xOffset;
  const ramWidth = k.ramWidth;
  const ram = new Uint8Array(ramWidth * 8);
  const frameOut = new Uint8Array(Math.ceil(width / 8) * height);
  const argCountLut = k.argCountLut;
  const validLut = k.validLut;
  let r = freshRegisters(ramWidth, height); let pendingOp = -1; let pendingNeed = 0; const args = [];
  let cachedFrame = null; let unmodeled = 0; let locked = false;
  const report = (detail) => { unmodeled++; io.emit('unmodeled', detail); };
  const mapping = () => r.startLine | (r.offset << 6) | (Number(r.remap) << 12) | (Number(r.comFlip) << 13) | (r.muxRatio << 14) | ((r.comPins & 0x30) << 16);
  const run = (op, a) => {
    /* SSD1309 FDh：A[2] = 1 锁住 MCU 接口，锁住时只有 FDh 本身被受理 */
    if (op === k.lock) { locked = Boolean(a[0] & 4); return; }
    if (locked) return;
    const before = mapping();
    const fn = CMD_TABLE[op];
    if (fn) fn(r, op, a, k);
    if (mapping() !== before) cachedFrame = null;
    const reason = k.effects[op]?.(a);
    if (reason) report({ command: op, args: a.slice(), reason });
  };
  const command = (byte) => {
    if (pendingOp < 0) {
      /* 命令表外的操作码：手册写明禁止输入、结果不可预期，不编造它的效果；下一个字节照常按命令解码 */
      if (validLut && !validLut[byte]) { if (!locked) report({ command: byte, reason: 'opcode is not in the datasheet command table' }); io.mark(); return; }
      const need = argCountLut[byte];
      if (need) { pendingOp = byte; pendingNeed = need; args.length = 0; } else run(byte, EMPTY_ARGS);
    } else {
      args.push(byte);
      if (args.length === pendingNeed) { const op = pendingOp; pendingOp = -1; run(op, args); }
    }
    io.mark();
  };
  const data = (byte) => {
    if (locked) return;
    if (r.page < 8 && r.col < ramWidth) {
      const at = r.page * ramWidth + r.col;
      if (ram[at] !== byte) { ram[at] = byte; cachedFrame = null; }
    }
    advance(r, k);
    io.mark();
  };
  const buildFrame = () => {
    cachedFrame ??= encodeFrame({ format: 'mono1-msb-rows', width, height, bytes: panelBits(ram, ramWidth, r, xOffset, width, height, frameOut, k.uprightComFlip) });
    return { ...cachedFrame };
  };
  /* 面板开关随帧发布：AE/AF 显示开关、A6/A7 反色、A4/A5 全亮；与 state 同源 */
  const frames = framePublisher(buildFrame, () => ({ on: r.on, inverted: r.inverted, allOn: r.allOn }));
  const reset = () => { ram.fill(0); r = freshRegisters(ramWidth, height); pendingOp = -1; pendingNeed = 0; args.length = 0; locked = false; cachedFrame = null; };
  const device = {
    state: () => ({
      on: r.on, inverted: r.inverted, allOn: r.allOn, contrast: r.contrast, muxRatio: r.muxRatio, comPins: r.comPins, scrolling: r.scrolling,
      ...(k.table ? { unmodeled } : {}), ...(k.lock ? { locked } : {}), frames: frames.count(), frame: frames.current(),
    }),
    publish: frames.publish,
    power: (on) => { if (!on) reset(); },
  };
  return { device, command, data, reset, status: () => (r.on ? 0 : 0x40) };
}

/* 面板映射：SSD1306/SSD1315/SSD1309/SH1106 常见模组 A1/C8（uprightComFlip=true）时 RAM 原样正立，A0/C0 分别左右、上下镜像；
   SSD1312 128×64 模组（对照 Solomon SSD1312 手册与 U8g2 u8x8_d_ssd1312_128x64_noname_init_seq）A1/C0（uprightComFlip=false）为正立，A0/C8 为左右、上下镜像；
   COM 看到的 RAM 行 = COM 索引 + 起始行 + 偏移。
   0xA8 (muxRatio) 决定有效扫描行数（activeLines = muxRatio + 1），超出该扫描范围的 COM 行为暗；
   0xDA (comPins: bit4 Alternative/Sequential, bit5 L/R remap) 按物理玻璃 COM 布线映射面板行到控制器 COM，配错时真实呈现隔行/压缩/上下错位。
   列：A1 时 RAM 列 = xOffset + x（列 127 接 SEG0），A0 时 RAM 列 = SEG 号 = ramWidth - 1 - xOffset - x，面板接在同一组 SEG 上 */
function panelBits(ram, ramWidth, r, xOffset, width, height, out, uprightComFlip = true) {
  const stride = Math.ceil(width / 8);
  const full = width >> 3;
  const tail = width & 7;
  const remap = r.remap;
  const comFlip = r.comFlip;
  const startOffset = r.startLine + r.offset;
  const revBase = ramWidth - 1 - xOffset;
  const activeLines = r.muxRatio + 1;
  const panelAlt = height > 32;
  const comAlt = Boolean(r.comPins & 0x10);
  const comLr = Boolean(r.comPins & 0x20);
  const half = height >> 1;
  for (let y = 0; y < height; y++) {
    const panelRow = (comFlip === uprightComFlip) ? y : height - 1 - y;
    let com;
    if (comAlt === panelAlt) {
      com = panelRow;
      if (comLr) {
        com = panelAlt ? (com ^ 1) : ((com + half) % height);
      }
    } else if (panelAlt) {
      /* 128×64 Alternative 玻璃误配为 Sequential (0xDA 0x02)：偶数行接前半 COM，奇数行接后半 COM */
      const baseCom = (panelRow & 1) ? (half + (panelRow >> 1)) : (panelRow >> 1);
      com = comLr ? (baseCom < half ? baseCom + half : baseCom - half) : baseCom;
    } else {
      /* 128×32 Sequential 玻璃误配为 Alternative (0xDA 0x12)：前半区接偶数 COM，后半区接奇数 COM */
      const baseCom = panelRow < half ? (panelRow << 1) : (((panelRow - half) << 1) + 1);
      com = comLr ? (baseCom ^ 1) : baseCom;
    }
    let o = y * stride;
    if (com >= activeLines) {
      out.fill(0, o, o + stride);
      continue;
    }
    const line = (com + startOffset) & 63;
    const ramRow = (line >> 3) * ramWidth;
    const bitMask = 1 << (line & 7);
    if (remap) {
      let col = ramRow + xOffset;
      for (let bx = 0; bx < full; bx++) {
        let acc = 0;
        if (ram[col] & bitMask) acc |= 0x80;
        if (ram[col + 1] & bitMask) acc |= 0x40;
        if (ram[col + 2] & bitMask) acc |= 0x20;
        if (ram[col + 3] & bitMask) acc |= 0x10;
        if (ram[col + 4] & bitMask) acc |= 0x08;
        if (ram[col + 5] & bitMask) acc |= 0x04;
        if (ram[col + 6] & bitMask) acc |= 0x02;
        if (ram[col + 7] & bitMask) acc |= 0x01;
        out[o++] = acc;
        col += 8;
      }
      if (tail) {
        let acc = 0;
        for (let b = 0; b < tail; b++) if (ram[col++] & bitMask) acc |= 0x80 >> b;
        out[o] = acc;
      }
    } else {
      let col = ramRow + revBase;
      for (let bx = 0; bx < full; bx++) {
        let acc = 0;
        if (ram[col] & bitMask) acc |= 0x80;
        if (ram[col - 1] & bitMask) acc |= 0x40;
        if (ram[col - 2] & bitMask) acc |= 0x20;
        if (ram[col - 3] & bitMask) acc |= 0x10;
        if (ram[col - 4] & bitMask) acc |= 0x08;
        if (ram[col - 5] & bitMask) acc |= 0x04;
        if (ram[col - 6] & bitMask) acc |= 0x02;
        if (ram[col - 7] & bitMask) acc |= 0x01;
        out[o++] = acc;
        col -= 8;
      }
      if (tail) {
        let acc = 0;
        for (let b = 0; b < tail; b++) if (ram[col--] & bitMask) acc |= 0x80 >> b;
        out[o] = acc;
      }
    }
  }
  return out;
}

/* 面板参数：面板窗口必须落在显存列内 */
const panelParams = (k) => ({ width: int(16, 128, 128), height: int(8, 64, 64), xOffset: int(0, k.ramWidth - 16, k.xOffset) });
const checkPanel = (k) => ({ width, xOffset }) => (width + xOffset > k.ramWidth
  ? `panel width ${width} at column offset ${xOffset} does not fit the ${k.ramWidth}-column display RAM (needs width + xOffset <= ${k.ramWidth})` : null);
const oledObservations = (k) => observe({
  boolean: `on inverted allOn scrolling${k.lock ? ' locked' : ''}`,
  number: `contrast muxRatio comPins frames frame.width frame.height${k.table ? ' unmodeled' : ''}`, object: 'frame', string: 'frame.format frame.sha256 frame.data',
});

/* I2C 接线：控制字节 Co=0 时后面全是同一种字节，Co=1 时只管下一个字节 */
function oledI2c(type, kind) {
  const k = CONTROLLERS[kind];
  return {
    type, chips: k.chips, needs: ['i2c'], pins: ['sda', 'scl'],
    observations: oledObservations(k),
    params: { address: address(0x3c), ...panelParams(k) },
    checkParams: checkPanel(k),
    create(io) {
      const m = createOled(io, kind);
      let isData = false; let expectControl = true; let stream = false;
      io.i2c(io.params.address, {
        begin: () => { expectControl = true; stream = false; },
        write(byte) {
          if (expectControl) { isData = Boolean(byte & 0x40); stream = !(byte & 0x80); expectControl = false; return true; }
          if (isData) m.data(byte); else m.command(byte);
          if (!stream) expectControl = true;
          return true;
        },
        read: () => m.status(),
      });
      return m.device;
    },
  };
}

function oledSpi(type, kind) {
  const k = CONTROLLERS[kind];
  return {
    type, chips: k.chips, needs: ['spi'], pins: ['mosi', 'sck', 'dc'], optionalPins: ['cs', 'rst'],
    observations: oledObservations(k),
    params: panelParams(k),
    checkParams: checkPanel(k),
    create(io) {
      const m = createOled(io, kind);
      dcSpi(io, { command: m.command, data: m.data, reset: m.reset });
      return m.device;
    },
  };
}

export const ssd1306 = oledI2c('ssd1306', 'ssd1306');
export const sh1106 = oledI2c('sh1106', 'sh1106');
export const ssd1306Spi = oledSpi('ssd1306-spi', 'ssd1306');
export const ssd1312 = oledI2c('ssd1312', 'ssd1312');
export const ssd1312Spi = oledSpi('ssd1312-spi', 'ssd1312');
export const ssd1315 = oledI2c('ssd1315', 'ssd1315');
export const ssd1315Spi = oledSpi('ssd1315-spi', 'ssd1315');
export const ssd1309 = oledI2c('ssd1309', 'ssd1309');
export const ssd1309Spi = oledSpi('ssd1309-spi', 'ssd1309');
export const sh1106Spi = oledSpi('sh1106-spi', 'sh1106');
