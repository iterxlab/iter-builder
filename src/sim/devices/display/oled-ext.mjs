/**
 * [INPUT]: 依赖 ../define 的 address、dcSpi、int、observe，../../world/frame 的 encodeFrame/framePublisher；
 *          命令集依据公开数据手册：Solomon Systech SSD1327（Rev 1.4）、SSD1331（Rev 1.4）、SSD1322（Rev 1.2），Sino Wealth CH1115（V1.0）。
 * [OUTPUT]: 对外提供 ssd1327、ssd1327Spi、ssd1331、ssd1322、ch1115、ch1115Spi 及汇总数组 OLED_EXT_DEVICES。
 * [POS]: sim/devices/display 的扩展 OLED 控制器族：
 *        - SSD1327（128x128 4-bit 16 级灰阶，I2C/SPI）：每字节 2 像素，0x15/0x75 窗口，0xA0 重映射（A[0] 列、A[1] 半字节、A[2] 方向、A[4] COM），0xFD 命令锁，按 4-bit 灰阶映射 rgb565be 帧。
 *        - SSD1331（96x64 RGB565/RGB332 SPI）：命令与参数均在 DC=0，像素数据在 DC=1；支持 0x15/0x75 窗口、0xA0 重映射/色深，以及 0x21 画线、0x22 矩形（含 0x26 填充）、0x23 复制、0x25 清除等硬件绘图指令，输出 rgb565be 帧。
 *        - SSD1322（256x64 4-bit 16 级灰阶宽屏 SPI）：480x128 显存按每列地址 2 字节（4 像素）组织，默认 colOffset=28（0x1C..0x5B）；DC=0 为操作码，DC=1 为命令参数或 0x5C 之后的像素数据，输出 rgb565be 帧。
 *        - CH1115（128x64 单色页寻址 I2C/SPI）：兼容 SH1106 风格页寻址与可配置列偏移（支持 132 列显存），输出 mono1-msb-rows 帧。
 *        全部控制器按显存/映射变更缓存帧编码，通过 framePublisher 发布带面板开关的标准帧事件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { encodeFrame, framePublisher } from '../../world/frame.mjs';
import { address, dcSpi, int, observe } from '../define.mjs';

/* 4-bit 灰阶 (0..15) 按位复制到 RGB565：0 → 0x0000，15 → 0xFFFF */
const GRAY4_RGB565 = Uint16Array.from({ length: 16 }, (_, n) => {
  const r5 = (n << 1) | (n >> 3);
  const g6 = (n << 2) | (n >> 2);
  return (r5 << 11) | (g6 << 5) | r5;
});
const GRAY4_HI = Uint8Array.from(GRAY4_RGB565, (w) => w >> 8);
const GRAY4_LO = Uint8Array.from(GRAY4_RGB565, (w) => w & 0xff);

const RGB332_565 = Uint16Array.from({ length: 256 }, (_, b) => {
  const r3 = (b >> 5) & 7;
  const g3 = (b >> 2) & 7;
  const b2 = b & 3;
  const r5 = (r3 << 2) | (r3 >> 1);
  const g6 = (g3 << 3) | g3;
  const b5 = (b2 << 3) | (b2 << 1) | (b2 >> 1);
  return (r5 << 11) | (g6 << 5) | b5;
});

function makeArgTable(map) {
  const lut = new Uint8Array(256);
  for (const [k, v] of Object.entries(map)) lut[Number(k)] = v;
  return lut;
}
const EMPTY_ARGS = [];

/* Solomon/Sino Wealth 共用 I2C 控制字节：Co=0 流式、Co=1 单字节；D/C#=1 数据、0 命令 */
function attachOledI2c(io, core) {
  let isData = false;
  let expectControl = true;
  let stream = false;
  io.i2c(io.params.address, {
    begin: () => { expectControl = true; stream = false; },
    write(byte) {
      if (expectControl) {
        isData = Boolean(byte & 0x40);
        stream = !(byte & 0x80);
        expectControl = false;
        return true;
      }
      if (isData) core.data(byte);
      else core.command(byte);
      if (!stream) expectControl = true;
      return true;
    },
    read: () => core.status(),
  });
}

/* ================================================================
 *  1. SSD1327 — 128x128 4-bit 灰阶 OLED (I2C / SPI)
 * ================================================================ */
const SSD1327_ARGC = makeArgTable({
  0x15: 2, 0x26: 6, 0x27: 6, 0x75: 2, 0x81: 1, 0xa0: 1, 0xa1: 1, 0xa2: 1,
  0xa8: 1, 0xab: 1, 0xb1: 1, 0xb3: 1, 0xb5: 1, 0xb6: 1, 0xb8: 15, 0xbc: 1,
  0xbe: 1, 0xd5: 1, 0xfd: 1,
});

function createSsd1327(io) {
  const { width, height, xOffset, yOffset } = io.params;
  const ram = new Uint8Array(64 * 128);
  const frameOut = new Uint8Array(width * height * 2);
  const fresh = () => ({
    colStart: 0, colEnd: 63, colMin: 0, colMax: 63, rowStart: 0, rowEnd: 127, rowMin: 0, rowMax: 127, col: 0, row: 0,
    contrast: 0x7f, remap: 0, startLine: 0, offset: 0,
    on: false, inverted: false, allOn: false, allOff: false, locked: false,
  });
  let r = fresh();
  let pendingOp = -1;
  let pendingNeed = 0;
  const args = [];
  let cachedFrame = null;

  const mappingKey = () => r.remap | (r.startLine << 8) | (r.offset << 15);

  const run = (op, a) => {
    if (op === 0xfd) { r.locked = Boolean(a[0] & 4); io.mark(); return; }
    if (r.locked) return;
    const before = mappingKey();
    switch (op) {
      case 0x15: r.colStart = a[0] & 0x3f; r.colEnd = a[1] & 0x3f; r.colMin = Math.min(r.colStart, r.colEnd); r.colMax = Math.max(r.colStart, r.colEnd); r.col = r.colStart; break;
      case 0x75: r.rowStart = a[0] & 0x7f; r.rowEnd = a[1] & 0x7f; r.rowMin = Math.min(r.rowStart, r.rowEnd); r.rowMax = Math.max(r.rowStart, r.rowEnd); r.row = r.rowStart; break;
      case 0x81: r.contrast = a[0]; break;
      case 0xa0: r.remap = a[0]; break;
      case 0xa1: r.startLine = a[0] & 0x7f; break;
      case 0xa2: r.offset = a[0] & 0x7f; break;
      case 0xa4: r.allOn = false; r.allOff = false; r.inverted = false; break;
      case 0xa5: r.allOn = true; r.allOff = false; r.inverted = false; break;
      case 0xa6: r.allOff = true; r.allOn = false; r.inverted = false; break;
      case 0xa7: r.inverted = true; r.allOn = false; r.allOff = false; break;
      case 0xae: r.on = false; break;
      case 0xaf: r.on = true; break;
      default: break;
    }
    if (mappingKey() !== before) cachedFrame = null;
    io.mark();
  };

  const command = (byte) => {
    if (pendingOp < 0) {
      const need = SSD1327_ARGC[byte];
      if (need) { pendingOp = byte; pendingNeed = need; args.length = 0; }
      else run(byte, EMPTY_ARGS);
    } else {
      args.push(byte);
      if (args.length === pendingNeed) {
        const op = pendingOp;
        pendingOp = -1;
        run(op, args);
      }
    }
  };

  const data = (byte) => {
    if (r.locked) return;
    const at = r.row * 64 + r.col;
    if (ram[at] !== byte) { ram[at] = byte; cachedFrame = null; }
    if (r.remap & 0x04) {
      if (++r.row > r.rowMax) { r.row = r.rowMin; if (++r.col > r.colMax) r.col = r.colMin; }
    } else if (++r.col > r.colMax) {
      r.col = r.colMin;
      if (++r.row > r.rowMax) r.row = r.rowMin;
    }
    io.mark();
  };

  const buildFrame = () => {
    if (cachedFrame === null) {
      const out = frameOut;
      const colRemap = (r.remap & 0x01) !== 0;
      const nibbleRemap = (r.remap & 0x02) !== 0;
      const comRemap = (r.remap & 0x10) !== 0;
      const lineShift = r.startLine + r.offset;
      let to = 0;
      for (let y = 0; y < height; y++) {
        const row = ((comRemap ? y + yOffset : 127 - (y + yOffset)) + lineShift) & 0x7f;
        const rowBase = row * 64;
        if (colRemap) {
          for (let x = 0; x < width; x++) {
            const px = xOffset + x;
            const byte = ram[rowBase + (px >> 1)];
            const gray = (((px & 1) === 0) !== nibbleRemap) ? (byte >> 4) & 0x0f : byte & 0x0f;
            out[to++] = GRAY4_HI[gray];
            out[to++] = GRAY4_LO[gray];
          }
        } else {
          for (let x = 0; x < width; x++) {
            const seg = 127 - (xOffset + x);
            const byte = ram[rowBase + (seg >> 1)];
            const gray = (((seg & 1) === 1) !== nibbleRemap) ? (byte >> 4) & 0x0f : byte & 0x0f;
            out[to++] = GRAY4_HI[gray];
            out[to++] = GRAY4_LO[gray];
          }
        }
      }
      cachedFrame = encodeFrame({ format: 'rgb565be', width, height, bytes: out });
    }
    return { ...cachedFrame };
  };

  const frames = framePublisher(buildFrame, () => ({ on: r.on && !r.allOff, inverted: r.inverted, allOn: r.allOn }));
  const reset = () => { ram.fill(0); r = fresh(); pendingOp = -1; pendingNeed = 0; args.length = 0; cachedFrame = null; io.mark(); };

  return {
    command,
    data,
    reset,
    status: () => (r.on ? 0 : 0x40),
    device: {
      state: () => ({
        on: r.on, inverted: r.inverted, allOn: r.allOn, allOff: r.allOff,
        contrast: r.contrast, remap: r.remap, locked: r.locked,
        frames: frames.count(), frame: frames.current(),
      }),
      publish: frames.publish,
      power: (on) => { if (!on) reset(); },
    },
  };
}

const SSD1327_OBS = observe({
  boolean: 'on inverted allOn allOff locked',
  number: 'contrast remap frames frame.width frame.height',
  object: 'frame',
  string: 'frame.format frame.sha256 frame.data',
});

const SSD1327_PANEL = {
  width: int(16, 128, 128), height: int(16, 128, 128),
  xOffset: int(0, 112, 0), yOffset: int(0, 112, 0),
};

const checkSsd1327 = ({ width, height, xOffset, yOffset }) => (
  width + xOffset > 128 || height + yOffset > 128
    ? `panel ${width}x${height} at offset ${xOffset},${yOffset} does not fit the 128x128 SSD1327 RAM`
    : null
);

export const ssd1327 = {
  type: 'ssd1327', chips: ['SSD1327'], needs: ['i2c'], pins: ['sda', 'scl'],
  observations: SSD1327_OBS,
  params: { address: address(0x3c), ...SSD1327_PANEL },
  checkParams: checkSsd1327,
  create(io) {
    const core = createSsd1327(io);
    attachOledI2c(io, core);
    return core.device;
  },
};

export const ssd1327Spi = {
  type: 'ssd1327-spi', chips: ['SSD1327'], needs: ['spi'], pins: ['mosi', 'sck', 'dc'], optionalPins: ['cs', 'rst'],
  observations: SSD1327_OBS,
  params: SSD1327_PANEL,
  checkParams: checkSsd1327,
  create(io) {
    const core = createSsd1327(io);
    dcSpi(io, { command: core.command, data: core.data, reset: core.reset });
    return core.device;
  },
};

/* ================================================================
 *  2. SSD1331 — 96x64 RGB565 SPI OLED
 * ================================================================ */
const SSD1331_ARGC = makeArgTable({
  0x15: 2, 0x21: 7, 0x22: 10, 0x23: 6, 0x24: 4, 0x25: 4, 0x26: 1, 0x27: 5,
  0x75: 2, 0x81: 1, 0x82: 1, 0x83: 1, 0x87: 1, 0x8a: 1, 0x8b: 1, 0x8c: 1,
  0xa0: 1, 0xa1: 1, 0xa2: 1, 0xa8: 1, 0xab: 5, 0xad: 1, 0xb0: 1, 0xb1: 1,
  0xb3: 1, 0xb8: 32, 0xbb: 1, 0xbe: 1, 0xfd: 1,
});

const ssd1331Color = (c, b, a) => (((c >> 1) & 0x1f) << 11) | ((b & 0x3f) << 5) | ((a >> 1) & 0x1f);

export const ssd1331 = {
  type: 'ssd1331', chips: ['SSD1331'], needs: ['spi'], pins: ['mosi', 'sck', 'dc'], optionalPins: ['cs', 'rst'],
  observations: observe({
    boolean: 'on inverted allOn bgr locked',
    number: 'remap pixelBytes frames frame.width frame.height',
    object: 'frame',
    string: 'frame.format frame.sha256 frame.data',
  }, { pixelBytes: 'bytes' }),
  params: {
    width: int(1, 96, 96), height: int(1, 64, 64),
    xOffset: int(0, 95, 0), yOffset: int(0, 63, 0),
  },
  checkParams({ width, height, xOffset, yOffset }) {
    if (width + xOffset > 96 || height + yOffset > 64) {
      return `panel ${width}x${height} at offset ${xOffset},${yOffset} does not fit the 96x64 SSD1331 RAM`;
    }
    return null;
  },
  create(io) {
    const { width, height, xOffset, yOffset } = io.params;
    const ram = new Uint8Array(96 * 64 * 2);
    const frameOut = new Uint8Array(width * height * 2);
    const fresh = () => ({
      colStart: 0, colEnd: 95, colMin: 0, colMax: 95, rowStart: 0, rowEnd: 63, rowMin: 0, rowMax: 63, col: 0, row: 0,
      remap: 0x40, startLine: 0, offset: 0, fillEnable: false,
      on: false, inverted: false, allOn: false, allOff: false, locked: false,
    });
    let r = fresh();
    let pendingOp = -1;
    let pendingNeed = 0;
    const args = [];
    let hiByte = -1;
    let pixelBytes = 0;
    let cachedFrame = null;

    const setRamPixel = (col, row, word) => {
      if (col < 0 || col >= 96 || row < 0 || row >= 64) return;
      const at = (row * 96 + col) * 2;
      const hi = word >> 8;
      const lo = word & 0xff;
      if (ram[at] !== hi || ram[at + 1] !== lo) {
        ram[at] = hi;
        ram[at + 1] = lo;
        cachedFrame = null;
      }
    };

    const drawLine = (x0, y0, x1, y1, word) => {
      let x = x0;
      let y = y0;
      const dx = Math.abs(x1 - x0);
      const sx = x0 < x1 ? 1 : -1;
      const dy = -Math.abs(y1 - y0);
      const sy = y0 < y1 ? 1 : -1;
      let err = dx + dy;
      while (true) {
        setRamPixel(x, y, word);
        if (x === x1 && y === y1) break;
        const e2 = 2 * err;
        if (e2 >= dy) { err += dy; x += sx; }
        if (e2 <= dx) { err += dx; y += sy; }
      }
    };

    const drawRect = (c1, r1, c2, r2, outline, fill) => {
      const x0 = Math.min(c1, c2); const x1 = Math.max(c1, c2);
      const y0 = Math.min(r1, r2); const y1 = Math.max(r1, r2);
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const border = x === x0 || x === x1 || y === y0 || y === y1;
          if (border) setRamPixel(x, y, outline);
          else if (r.fillEnable) setRamPixel(x, y, fill);
        }
      }
    };

    const copyWindow = (c1, r1, c2, r2, nc, nr) => {
      const x0 = Math.min(c1, c2); const x1 = Math.max(c1, c2);
      const y0 = Math.min(r1, r2); const y1 = Math.max(r1, r2);
      const w = x1 - x0 + 1;
      const h = y1 - y0 + 1;
      const snap = new Uint16Array(w * h);
      for (let dy = 0; dy < h; dy++) {
        for (let dx = 0; dx < w; dx++) {
          const src = ((y0 + dy) * 96 + (x0 + dx)) * 2;
          snap[dy * w + dx] = (ram[src] << 8) | ram[src + 1];
        }
      }
      for (let dy = 0; dy < h; dy++) {
        for (let dx = 0; dx < w; dx++) setRamPixel(nc + dx, nr + dy, snap[dy * w + dx]);
      }
    };

    const mappingKey = () => (r.remap & 0x12) | (r.startLine << 8) | (r.offset << 14);

    const run = (op, a) => {
      if (op === 0xfd) { r.locked = Boolean(a[0] & 4); io.mark(); return; }
      if (r.locked) return;
      const before = mappingKey();
      switch (op) {
        case 0x15: r.colStart = Math.min(95, a[0]); r.colEnd = Math.min(95, a[1]); r.colMin = Math.min(r.colStart, r.colEnd); r.colMax = Math.max(r.colStart, r.colEnd); r.col = r.colStart; break;
        case 0x75: r.rowStart = Math.min(63, a[0]); r.rowEnd = Math.min(63, a[1]); r.rowMin = Math.min(r.rowStart, r.rowEnd); r.rowMax = Math.max(r.rowStart, r.rowEnd); r.row = r.rowStart; break;
        case 0x21: drawLine(a[0], a[1], a[2], a[3], ssd1331Color(a[4], a[5], a[6])); break;
        case 0x22: drawRect(a[0], a[1], a[2], a[3], ssd1331Color(a[4], a[5], a[6]), ssd1331Color(a[7], a[8], a[9])); break;
        case 0x23: copyWindow(a[0], a[1], a[2], a[3], a[4], a[5]); break;
        case 0x25: {
          const x0 = Math.min(a[0], a[2]); const x1 = Math.max(a[0], a[2]);
          const y0 = Math.min(a[1], a[3]); const y1 = Math.max(a[1], a[3]);
          for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) setRamPixel(x, y, 0);
          break;
        }
        case 0x26: r.fillEnable = Boolean(a[0] & 1); break;
        case 0xa0: r.remap = a[0]; hiByte = -1; break;
        case 0xa1: r.startLine = a[0] & 0x3f; break;
        case 0xa2: r.offset = a[0] & 0x3f; break;
        case 0xa4: r.allOn = false; r.allOff = false; r.inverted = false; break;
        case 0xa5: r.allOn = true; r.allOff = false; r.inverted = false; break;
        case 0xa6: r.allOff = true; r.allOn = false; r.inverted = false; break;
        case 0xa7: r.inverted = true; r.allOn = false; r.allOff = false; break;
        case 0xae: r.on = false; break;
        case 0xaf: r.on = true; break;
        default: break;
      }
      if (mappingKey() !== before) cachedFrame = null;
      io.mark();
    };

    const command = (byte) => {
      hiByte = -1;
      if (pendingOp < 0) {
        const need = SSD1331_ARGC[byte];
        if (need) { pendingOp = byte; pendingNeed = need; args.length = 0; }
        else run(byte, EMPTY_ARGS);
      } else {
        args.push(byte);
        if (args.length === pendingNeed) {
          const op = pendingOp;
          pendingOp = -1;
          run(op, args);
        }
      }
    };

    const putPixel = (word) => {
      setRamPixel(r.col, r.row, word);
      if (r.remap & 0x01) {
        if (++r.row > r.rowMax) { r.row = r.rowMin; if (++r.col > r.colMax) r.col = r.colMin; }
      } else if (++r.col > r.colMax) {
        r.col = r.colMin;
        if (++r.row > r.rowMax) r.row = r.rowMin;
      }
      pixelBytes += 2;
      io.mark();
    };

    const data = (byte) => {
      if (r.locked) return;
      if ((r.remap & 0xc0) === 0) {
        putPixel(RGB332_565[byte]);
        return;
      }
      if (hiByte < 0) { hiByte = byte; return; }
      const word = (hiByte << 8) | byte;
      hiByte = -1;
      putPixel(word);
    };

    const reset = () => { ram.fill(0); r = fresh(); pendingOp = -1; pendingNeed = 0; args.length = 0; hiByte = -1; cachedFrame = null; io.mark(); };
    dcSpi(io, { command, data, reset });

    const buildFrame = () => {
      if (cachedFrame === null) {
        const out = frameOut;
        const colRemap = (r.remap & 0x02) !== 0;
        const comRemap = (r.remap & 0x10) !== 0;
        const lineShift = r.startLine + r.offset;
        const rowBytes = width * 2;
        for (let y = 0; y < height; y++) {
          const row = ((comRemap ? y + yOffset : 63 - (y + yOffset)) + lineShift) & 0x3f;
          const toBase = y * rowBytes;
          if (colRemap) {
            const fromBase = (row * 96 + xOffset) * 2;
            out.set(ram.subarray(fromBase, fromBase + rowBytes), toBase);
          } else {
            let from = (row * 96 + (95 - xOffset)) * 2;
            let to = toBase;
            for (let x = 0; x < width; x++) {
              out[to++] = ram[from];
              out[to++] = ram[from + 1];
              from -= 2;
            }
          }
        }
        cachedFrame = encodeFrame({ format: 'rgb565be', width, height, bytes: out });
      }
      return { ...cachedFrame };
    };

    const frames = framePublisher(buildFrame, () => ({ on: r.on && !r.allOff, inverted: r.inverted, allOn: r.allOn, bgr: Boolean(r.remap & 0x04) }));
    return {
      state: () => ({
        on: r.on, inverted: r.inverted, allOn: r.allOn, bgr: Boolean(r.remap & 0x04),
        remap: r.remap, locked: r.locked, pixelBytes, frames: frames.count(), frame: frames.current(),
      }),
      publish: frames.publish,
      power: (on) => { if (!on) reset(); },
    };
  },
};

/* ================================================================
 *  3. SSD1322 — 256x64 4-bit 灰阶宽屏 SPI OLED
 *     4-wire SPI: DC=0 操作码，DC=1 命令参数或 0x5C 写显存数据
 * ================================================================ */
const SSD1322_ARGC = makeArgTable({
  0x15: 2, 0x75: 2, 0xa0: 2, 0xa1: 1, 0xa2: 1, 0xa8: 2, 0xab: 1, 0xb1: 1,
  0xb3: 1, 0xb4: 2, 0xb5: 1, 0xb6: 1, 0xb8: 15, 0xbb: 1, 0xbe: 1, 0xc1: 1,
  0xc7: 1, 0xca: 1, 0xd1: 2, 0xfd: 1,
});

export const ssd1322 = {
  type: 'ssd1322', chips: ['SSD1322'], needs: ['spi'], pins: ['mosi', 'sck', 'dc'], optionalPins: ['cs', 'rst'],
  observations: observe({
    boolean: 'on inverted allOn locked',
    number: 'contrast masterContrast remap frames frame.width frame.height',
    object: 'frame',
    string: 'frame.format frame.sha256 frame.data',
  }),
  params: {
    width: int(4, 480, 256),
    height: int(1, 128, 64),
    colOffset: int(0, 119, 28),
  },
  checkParams({ width, colOffset }) {
    if (width + colOffset * 4 > 480) {
      return `panel width ${width} at column offset ${colOffset} (${colOffset * 4} px) does not fit the 480-pixel SSD1322 RAM`;
    }
    return null;
  },
  create(io) {
    const { width, height, colOffset } = io.params;
    /* 120 列地址 × 2 字节/列（4 像素/列）× 128 行 */
    const ram = new Uint8Array(120 * 2 * 128);
    const frameOut = new Uint8Array(width * height * 2);
    const fresh = () => ({
      colStart: 0, colEnd: 119, colMin: 0, colMax: 119, rowStart: 0, rowEnd: 127, rowMin: 0, rowMax: 127, col: 0, row: 0, subByte: 0,
      remap: 0x00, dualCom: 0x01, startLine: 0, offset: 0,
      contrast: 0x7f, masterContrast: 0x0f,
      on: false, inverted: false, allOn: false, allOff: false, locked: false,
    });
    let r = fresh();
    let cmd = -1;
    const args = [];
    let cachedFrame = null;

    const mappingKey = () => r.remap | (r.startLine << 8) | (r.offset << 15);

    const runWithArgs = (op, a) => {
      if (op === 0xfd) { r.locked = Boolean(a[0] & 4); io.mark(); return; }
      if (r.locked) return;
      const before = mappingKey();
      switch (op) {
        case 0x15: r.colStart = Math.min(119, a[0] & 0x7f); r.colEnd = Math.min(119, a[1] & 0x7f); r.colMin = Math.min(r.colStart, r.colEnd); r.colMax = Math.max(r.colStart, r.colEnd); r.col = r.colStart; r.subByte = 0; break;
        case 0x75: r.rowStart = a[0] & 0x7f; r.rowEnd = a[1] & 0x7f; r.rowMin = Math.min(r.rowStart, r.rowEnd); r.rowMax = Math.max(r.rowStart, r.rowEnd); r.row = r.rowStart; break;
        case 0xa0: r.remap = a[0]; r.dualCom = a[1]; break;
        case 0xa1: r.startLine = a[0] & 0x7f; break;
        case 0xa2: r.offset = a[0] & 0x7f; break;
        case 0xc1: r.contrast = a[0]; break;
        case 0xc7: r.masterContrast = a[0] & 0x0f; break;
        default: break;
      }
      if (mappingKey() !== before) cachedFrame = null;
      io.mark();
    };

    const command = (byte) => {
      cmd = byte;
      args.length = 0;
      if (r.locked && byte !== 0xfd) return;
      switch (byte) {
        case 0x5c: r.col = r.colStart; r.row = r.rowStart; r.subByte = 0; break;
        case 0xa4: r.allOff = true; r.allOn = false; r.inverted = false; io.mark(); break;
        case 0xa5: r.allOn = true; r.allOff = false; r.inverted = false; io.mark(); break;
        case 0xa6: r.allOn = false; r.allOff = false; r.inverted = false; io.mark(); break;
        case 0xa7: r.inverted = true; r.allOn = false; r.allOff = false; io.mark(); break;
        case 0xae: r.on = false; io.mark(); break;
        case 0xaf: r.on = true; io.mark(); break;
        default: break;
      }
    };

    const writeRam = (byte) => {
      if (r.locked) return;
      const at = (r.row * 120 + r.col) * 2 + r.subByte;
      if (ram[at] !== byte) { ram[at] = byte; cachedFrame = null; }
      if (++r.subByte < 2) { io.mark(); return; }
      r.subByte = 0;
      if (r.remap & 0x01) {
        if (++r.row > r.rowMax) { r.row = r.rowMin; if (++r.col > r.colMax) r.col = r.colMin; }
      } else if (++r.col > r.colMax) {
        r.col = r.colMin;
        if (++r.row > r.rowMax) r.row = r.rowMin;
      }
      io.mark();
    };

    const data = (byte) => {
      if (cmd === 0x5c) { writeRam(byte); return; }
      if (cmd < 0) return;
      const need = SSD1322_ARGC[cmd];
      if (!need) return;
      args.push(byte);
      if (args.length === need) {
        runWithArgs(cmd, args);
        args.length = 0;
      }
    };

    const reset = () => { ram.fill(0); r = fresh(); cmd = -1; args.length = 0; cachedFrame = null; io.mark(); };
    dcSpi(io, { command, data, reset });

    const buildFrame = () => {
      if (cachedFrame === null) {
        const out = frameOut;
        const colRemap = (r.remap & 0x02) !== 0;
        const nibbleRemap = (r.remap & 0x04) !== 0;
        const comRemap = (r.remap & 0x10) !== 0;
        const lineShift = r.startLine + r.offset;
        const segStart = colOffset * 4;
        const fastRow = !colRemap && (width & 3) === 0;
        let to = 0;
        for (let y = 0; y < height; y++) {
          const row = ((comRemap ? y : height - 1 - y) + lineShift) & 0x7f;
          const rowBase = row * 240;
          if (fastRow) {
            let base = rowBase + colOffset * 2;
            const cols = width >> 2;
            if (nibbleRemap) {
              for (let c = 0; c < cols; c++) {
                const b0 = ram[base++];
                const b1 = ram[base++];
                const g0 = (b0 >> 4) & 0x0f; const g1 = b0 & 0x0f;
                const g2 = (b1 >> 4) & 0x0f; const g3 = b1 & 0x0f;
                out[to++] = GRAY4_HI[g0]; out[to++] = GRAY4_LO[g0];
                out[to++] = GRAY4_HI[g1]; out[to++] = GRAY4_LO[g1];
                out[to++] = GRAY4_HI[g2]; out[to++] = GRAY4_LO[g2];
                out[to++] = GRAY4_HI[g3]; out[to++] = GRAY4_LO[g3];
              }
            } else {
              for (let c = 0; c < cols; c++) {
                const b0 = ram[base++];
                const b1 = ram[base++];
                const g0 = b1 & 0x0f; const g1 = (b1 >> 4) & 0x0f;
                const g2 = b0 & 0x0f; const g3 = (b0 >> 4) & 0x0f;
                out[to++] = GRAY4_HI[g0]; out[to++] = GRAY4_LO[g0];
                out[to++] = GRAY4_HI[g1]; out[to++] = GRAY4_LO[g1];
                out[to++] = GRAY4_HI[g2]; out[to++] = GRAY4_LO[g2];
                out[to++] = GRAY4_HI[g3]; out[to++] = GRAY4_LO[g3];
              }
            }
          } else {
            for (let x = 0; x < width; x++) {
              const seg = segStart + x;
              const physSeg = colRemap ? 479 - seg : seg;
              const base = rowBase + ((physSeg >> 2) << 1);
              const sub = physSeg & 3;
              let gray;
              if (nibbleRemap) {
                gray = sub < 2 ? (sub === 0 ? (ram[base] >> 4) & 0x0f : ram[base] & 0x0f)
                  : (sub === 2 ? (ram[base + 1] >> 4) & 0x0f : ram[base + 1] & 0x0f);
              } else {
                gray = sub < 2 ? (sub === 0 ? ram[base + 1] & 0x0f : (ram[base + 1] >> 4) & 0x0f)
                  : (sub === 2 ? ram[base] & 0x0f : (ram[base] >> 4) & 0x0f);
              }
              out[to++] = GRAY4_HI[gray];
              out[to++] = GRAY4_LO[gray];
            }
          }
        }
        cachedFrame = encodeFrame({ format: 'rgb565be', width, height, bytes: out });
      }
      return { ...cachedFrame };
    };

    const frames = framePublisher(buildFrame, () => ({ on: r.on && !r.allOff, inverted: r.inverted, allOn: r.allOn }));
    return {
      state: () => ({
        on: r.on, inverted: r.inverted, allOn: r.allOn,
        contrast: r.contrast, masterContrast: r.masterContrast, remap: r.remap, locked: r.locked,
        frames: frames.count(), frame: frames.current(),
      }),
      publish: frames.publish,
      power: (on) => { if (!on) reset(); },
    };
  },
};

/* ================================================================
 *  4. CH1115 — 128x64 单色页寻址 OLED (I2C / SPI)，兼容 SH1106 列偏移
 * ================================================================ */
const CH1115_RAM_W = 132;
const CH1115_ARGC = makeArgTable({
  0x81: 1, 0x82: 1, 0xa8: 1, 0xad: 1, 0xd3: 1, 0xd5: 1, 0xd6: 1,
  0xd9: 1, 0xda: 1, 0xdb: 1, 0xdc: 1,
});

function createCh1115(io) {
  const { width, height, xOffset } = io.params;
  const ram = new Uint8Array(CH1115_RAM_W * 8);
  const stride = Math.ceil(width / 8);
  const frameOut = new Uint8Array(stride * height);
  const fresh = () => ({
    col: 0, page: 0, contrast: 0x80,
    on: false, inverted: false, allOn: false, remap: false, comFlip: false,
    startLine: 0, offset: 0,
  });
  let r = fresh();
  let pendingOp = -1;
  let pendingNeed = 0;
  const args = [];
  let cachedFrame = null;

  const mappingKey = () => r.startLine | (r.offset << 6) | (Number(r.remap) << 12) | (Number(r.comFlip) << 13);

  const run = (op, a) => {
    const before = mappingKey();
    if (op <= 0x0f) r.col = (r.col & 0xf0) | (op & 0x0f);
    else if (op >= 0x10 && op <= 0x1f) r.col = (r.col & 0x0f) | ((op & 0x0f) << 4);
    else if (op >= 0x40 && op <= 0x7f) r.startLine = op & 0x3f;
    else if (op === 0x81) r.contrast = a[0];
    else if (op === 0xa0 || op === 0xa1) r.remap = Boolean(op & 1);
    else if (op === 0xa4 || op === 0xa5) r.allOn = Boolean(op & 1);
    else if (op === 0xa6 || op === 0xa7) r.inverted = Boolean(op & 1);
    else if (op === 0xae || op === 0xaf) r.on = Boolean(op & 1);
    else if (op >= 0xb0 && op <= 0xb7) r.page = op & 7;
    else if (op >= 0xc0 && op <= 0xcf) r.comFlip = Boolean(op & 8);
    else if (op === 0xd3) r.offset = a[0] & 0x3f;
    if (mappingKey() !== before) cachedFrame = null;
    io.mark();
  };

  const command = (byte) => {
    if (pendingOp < 0) {
      const need = CH1115_ARGC[byte];
      if (need) { pendingOp = byte; pendingNeed = need; args.length = 0; }
      else run(byte, EMPTY_ARGS);
    } else {
      args.push(byte);
      if (args.length === pendingNeed) {
        const op = pendingOp;
        pendingOp = -1;
        run(op, args);
      }
    }
  };

  const data = (byte) => {
    if (r.page < 8 && r.col < CH1115_RAM_W) {
      const at = r.page * CH1115_RAM_W + r.col;
      if (ram[at] !== byte) { ram[at] = byte; cachedFrame = null; }
    }
    if (r.col < CH1115_RAM_W - 1) r.col++;
    io.mark();
  };

  const buildFrame = () => {
    if (cachedFrame === null) {
      const out = frameOut;
      const lineShift = r.startLine + r.offset;
      const remap = r.remap;
      const comFlip = r.comFlip;
      const revStart = CH1115_RAM_W - 1 - xOffset;
      for (let y = 0; y < height; y++) {
        const row = comFlip ? y : height - 1 - y;
        const line = (row + lineShift) & 63;
        const pageBase = (line >> 3) * CH1115_RAM_W;
        const bitMask = 1 << (line & 7);
        const outRow = y * stride;
        let bx = 0;
        if (remap) {
          let col = pageBase + xOffset;
          for (let x = 0; x < width; x += 8) {
            let acc = 0;
            const lim = width - x < 8 ? width - x : 8;
            for (let b = 0; b < lim; b++) {
              if (ram[col++] & bitMask) acc |= 0x80 >> b;
            }
            out[outRow + bx++] = acc;
          }
        } else {
          let col = pageBase + revStart;
          for (let x = 0; x < width; x += 8) {
            let acc = 0;
            const lim = width - x < 8 ? width - x : 8;
            for (let b = 0; b < lim; b++) {
              if (ram[col--] & bitMask) acc |= 0x80 >> b;
            }
            out[outRow + bx++] = acc;
          }
        }
      }
      cachedFrame = encodeFrame({ format: 'mono1-msb-rows', width, height, bytes: out });
    }
    return { ...cachedFrame };
  };

  const frames = framePublisher(buildFrame, () => ({ on: r.on, inverted: r.inverted, allOn: r.allOn }));
  const reset = () => { ram.fill(0); r = fresh(); pendingOp = -1; pendingNeed = 0; args.length = 0; cachedFrame = null; io.mark(); };

  return {
    command,
    data,
    reset,
    status: () => (r.on ? 0 : 0x40),
    device: {
      state: () => ({
        on: r.on, inverted: r.inverted, allOn: r.allOn, contrast: r.contrast,
        frames: frames.count(), frame: frames.current(),
      }),
      publish: frames.publish,
      power: (on) => { if (!on) reset(); },
    },
  };
}

const CH1115_OBS = observe({
  boolean: 'on inverted allOn',
  number: 'contrast frames frame.width frame.height',
  object: 'frame',
  string: 'frame.format frame.sha256 frame.data',
});

const CH1115_PANEL = {
  width: int(16, 128, 128), height: int(8, 64, 64), xOffset: int(0, CH1115_RAM_W - 16, 0),
};

const checkCh1115 = ({ width, xOffset }) => (
  width + xOffset > CH1115_RAM_W
    ? `panel width ${width} at column offset ${xOffset} does not fit the ${CH1115_RAM_W}-column CH1115 RAM`
    : null
);

export const ch1115 = {
  type: 'ch1115', chips: ['CH1115'], needs: ['i2c'], pins: ['sda', 'scl'],
  observations: CH1115_OBS,
  params: { address: address(0x3c), ...CH1115_PANEL },
  checkParams: checkCh1115,
  create(io) {
    const core = createCh1115(io);
    attachOledI2c(io, core);
    return core.device;
  },
};

export const ch1115Spi = {
  type: 'ch1115-spi', chips: ['CH1115'], needs: ['spi'], pins: ['mosi', 'sck', 'dc'], optionalPins: ['cs', 'rst'],
  observations: CH1115_OBS,
  params: CH1115_PANEL,
  checkParams: checkCh1115,
  create(io) {
    const core = createCh1115(io);
    dcSpi(io, { command: core.command, data: core.data, reset: core.reset });
    return core.device;
  },
};

export const OLED_EXT_DEVICES = [ssd1327, ssd1327Spi, ssd1331, ssd1322, ch1115, ch1115Spi];
