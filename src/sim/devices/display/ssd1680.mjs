/**
 * [INPUT]: 依赖 ../define 的 dcSpi、int、num，../../world/frame；命令集依据 Solomon SSD1680 公开数据手册。
 * [OUTPUT]: 对外提供 ssd1680 设备定义。
 * [POS]: sim/devices/display 的电子纸；写 RAM 不改变画面，只有激活刷新并等 BUSY 结束才把 RAM 落到面板（按 0x21 的 RAM 内容选项：原样 / 全 0 / 反相）；面板内容掉电保留，RAM 掉电丢失。
 *        电子纸没有“显示开关”：休眠与掉电都不擦面板，反色在刷新时已落进面板内容，所以 refresh 事件的 bw / red 就是面板此刻的样子。
 *        面板编码在完成刷新后才失效；读状态与发事件返回独立帧对象。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { encodeFrame } from '../../world/frame.mjs';
import { dcSpi, int, num, observe } from '../define.mjs';

const CMD = { SLEEP: 0x10, ENTRY: 0x11, SWRESET: 0x12, ACTIVATE: 0x20, UPDATE_CTRL1: 0x21, WRITE_BW: 0x24, WRITE_RED: 0x26, X_RANGE: 0x44, Y_RANGE: 0x45, X_COUNT: 0x4e, Y_COUNT: 0x4f };
const le16 = (a, i) => a[i] | ((a[i + 1] ?? 0) << 8);
const freshRegs = (xBytes, lines) => ({ entry: 3, xMin: 0, xMax: xBytes - 1, yMin: 0, yMax: lines - 1, x: 0, y: 0, sleeping: false, bwOption: 0, redOption: 0 });

/* Display Update Control 1 的 RAM 内容选项（每个 RAM 一个半字节）：0 原样、4 当作全 0、8 反相；刷新时按它把 RAM 落到面板，所以电子纸的“反色”就在面板内容里 */
function applyRamOption(dst, src, option) {
  if (option === 4) { dst.fill(0); return; }
  if (option === 8) {
    for (let i = 0, len = src.length; i < len; i++) dst[i] = src[i] ^ 0xff;
    return;
  }
  dst.set(src);
}

/* 设置类命令：收够字节数即生效 */
const SETTERS = {
  [CMD.ENTRY]: { n: 1, run: (r, a) => { r.entry = a[0] & 7; } },
  [CMD.X_RANGE]: { n: 2, run: (r, a) => { r.xMin = Math.min(a[0], a[1]) & 0x3f; r.xMax = Math.max(a[0], a[1]) & 0x3f; } },
  [CMD.Y_RANGE]: { n: 4, run: (r, a) => { const s = le16(a, 0); const e = le16(a, 2); r.yMin = Math.min(s, e); r.yMax = Math.max(s, e); } },
  [CMD.X_COUNT]: { n: 1, run: (r, a) => { r.x = a[0] & 0x3f; } },
  [CMD.Y_COUNT]: { n: 2, run: (r, a) => { r.y = le16(a, 0); } },
  [CMD.UPDATE_CTRL1]: { n: 2, run: (r, a) => { r.redOption = a[0] >> 4; r.bwOption = a[0] & 0x0f; } },
};

/* 数据进入模式：bit0 X 增、bit1 Y 增、bit2 先走 Y；到窗口边界回绕并进位到另一轴 */
function step(r) {
  const xUp = (r.entry & 1) !== 0;
  const yUp = (r.entry & 2) !== 0;
  if (r.entry & 4) {
    r.y += yUp ? 1 : -1;
    if (r.y < r.yMin || r.y > r.yMax) {
      r.y = yUp ? r.yMin : r.yMax;
      r.x += xUp ? 1 : -1;
      if (r.x < r.xMin || r.x > r.xMax) r.x = xUp ? r.xMin : r.xMax;
    }
    return;
  }
  r.x += xUp ? 1 : -1;
  if (r.x < r.xMin || r.x > r.xMax) {
    r.x = xUp ? r.xMin : r.xMax;
    r.y += yUp ? 1 : -1;
    if (r.y < r.yMin || r.y > r.yMax) r.y = yUp ? r.yMin : r.yMax;
  }
}

export const ssd1680 = {
  type: 'ssd1680', needs: ['spi', 'gpio-in'], pins: ['mosi', 'sck', 'dc', 'busy'], optionalPins: ['cs', 'rst'],
  observations: observe({boolean: 'busy sleeping', number: 'refreshes bw.width bw.height red.width red.height', object: 'bw red', string: 'bw.format bw.sha256 bw.data red.format red.sha256 red.data'}),
  params: { width: int(1, 176, 122), height: int(1, 296, 250), refreshMs: num(0, 60000, 1500) },
  create(io) {
    const { width, height, refreshMs } = io.params;
    const xBytes = Math.ceil(width / 8); const size = xBytes * height;
    const panelBw = new Uint8Array(size).fill(0xff); const panelRed = new Uint8Array(size);
    let ramBw = new Uint8Array(size).fill(0xff); let ramRed = new Uint8Array(size);
    let r = freshRegs(xBytes, height); let cmd = null; const args = []; let busy = false; let refreshes = 0;
    let cachedBw = null; let cachedRed = null;
    const setBusy = (on) => { busy = on; io.drive('busy', on ? 1 : 0); };
    const hold = (ms, done) => { setBusy(true); io.after(ms * 1000, () => { setBusy(false); done?.(); }); };
    const refresh = () => hold(refreshMs, () => {
      applyRamOption(panelBw, ramBw, r.bwOption);
      applyRamOption(panelRed, ramRed, r.redOption);
      refreshes++;
      cachedBw = null; cachedRed = null;
      io.emit('refresh', { refreshes, ...panelFrames() });
    });
    const panelFrame = (bytes) => encodeFrame({ format: 'mono1-msb-rows', width, height, bytes });
    const panelFrames = () => ({ bw: { ...(cachedBw ??= panelFrame(panelBw)) }, red: { ...(cachedRed ??= panelFrame(panelRed)) } });
    const softReset = () => { const sleeping = r.sleeping; r = freshRegs(xBytes, height); r.sleeping = sleeping; hold(10); };
    const command = (b) => {
      if (r.sleeping) return;
      cmd = b; args.length = 0;
      if (b === CMD.SWRESET) softReset();
      if (b === CMD.ACTIVATE) refresh();
    };
    const writeRam = (ram, b) => {
      if (r.y < height && r.x < xBytes) ram[r.y * xBytes + r.x] = b;
      if (r.entry === 3) {
        if (++r.x > r.xMax) {
          r.x = r.xMin;
          if (++r.y > r.yMax) r.y = r.yMin;
        }
      } else step(r);
    };
    const data = (b) => {
      if (r.sleeping) return;
      if (cmd === CMD.WRITE_BW) { writeRam(ramBw, b); return; }
      if (cmd === CMD.WRITE_RED) { writeRam(ramRed, b); return; }
      if (cmd === CMD.SLEEP) { r.sleeping = b !== 0; return; }
      const op = SETTERS[cmd];
      if (!op) return;
      args.push(b);
      if (args.length === op.n) { op.run(r, args); args.length = 0; }
    };
    const hardReset = () => { r = freshRegs(xBytes, height); cmd = null; setBusy(false); };
    dcSpi(io, { command, data, reset: hardReset });
    setBusy(false);
    return {
      state: () => ({ busy, sleeping: r.sleeping, refreshes, ...panelFrames() }),
      power: (on) => {
        if (on) { hardReset(); return; }
        ramBw = new Uint8Array(size).fill(0xff); ramRed = new Uint8Array(size); busy = false; cmd = null;
      },
    };
  },
};
