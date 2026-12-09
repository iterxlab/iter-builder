/**
 * [INPUT]: 依赖 ../define 的 dcSpi、int、observe，../../world/frame 的 encodeFrame/framePublisher；
 *          命令集依据 Sitronix ST7920（V4.0）§§6–7 与 UltraChip UC1701x（Rev 1.0，JLX12864G）§8–9。
 * [OUTPUT]: 对外提供 st7920、uc1701 及汇总数组 MONO_LCD_DEVICES。
 * [POS]: sim/devices/display 的单色点阵液晶控制器：
 *        - st7920（128x64 ST7920 3 线串行同步液晶）：同步字节 0xF8（写指令）/ 0xFA（写数据）+ 高/低半字节（兼容单字节与流式连续半字节对），
 *          支持基本指令集（DDRAM 文本、显示开关）与扩展指令集（0x34/0x36 GDRAM 绘图开关、两步 0x80|y + 0x80|x 设 GDRAM 地址，32×16 字上下半屏映射），
 *          可选 rs（手册原生高电平有效片选）、cs（低电平有效片选）与 rst（低电平复位）；输出 mono1-msb-rows 标准帧。
 *        - uc1701（JLX12864G / UC1701 128x64 四线 SPI 点阵液晶）：132 列 × 8 页显存，支持页/列地址、对比度（0x81）、起始行（0x40..0x7F）、
 *          SEG/COM 方向（0xA0/0xA1、0xC0/0xC8，适配 JLX12864G/U8g2 标准 0xA0+0xC8 正向）、反色/全亮/开关、软件复位（0xE2）及多字节配置命令（0xAC/0xAD/0xF8/0xFA）；
 *          输出 mono1-msb-rows 标准帧。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { encodeFrame, framePublisher } from '../../world/frame.mjs';
import { dcSpi, int, observe } from '../define.mjs';

/* ================================================================
 *  1. ST7920 — 128x64 3 线串行同步点阵液晶 (0xF8 / 0xFA)
 * ================================================================ */
const ST7920_W = 128;
const ST7920_H = 64;
const ST7920_STRIDE = 16; // 128 / 8

export const st7920 = {
  type: 'st7920',
  chips: ['ST7920'],
  needs: ['spi'],
  pins: ['mosi', 'sck'],
  optionalPins: ['rs', 'cs', 'rst'],
  observations: observe({
    boolean: 'on graphic extended',
    number: 'frames frame.width frame.height',
    object: 'frame',
    string: 'ddram frame.format frame.sha256 frame.data',
  }),
  params: {
    width: int(16, ST7920_W, ST7920_W),
    height: int(16, ST7920_H, ST7920_H),
  },
  create(io) {
    const { width, height } = io.params;
    const gdram = new Uint8Array(ST7920_STRIDE * ST7920_H);
    const ddram = new Uint8Array(64).fill(0x20);
    const fresh = () => ({
      displayOn: false,
      graphic: false,
      extended: false,
      target: 'ddram',
      ddramAddr: 0,
      gdramY: 0,
      gdramX: 0,
      gdramSub: 0,
      expectGdramX: false,
    });
    let r = fresh();
    let syncMode = null; // 0xf8 cmd write, 0xfa data write
    let hiNibble = null;
    let cachedFrame = null;

    const resetPacket = () => { syncMode = null; hiNibble = null; };
    const resetAll = () => {
      gdram.fill(0);
      ddram.fill(0x20);
      r = fresh();
      resetPacket();
      cachedFrame = null;
      io.mark();
    };

    const handleCommand = (val) => {
      /* 扩展模式下连续两条 0x80..0xBF 分别设定 GDRAM 垂直地址与水平字地址 */
      if (r.extended && (val & 0x80)) {
        if (!r.expectGdramX) {
          r.gdramY = val & 0x3f;
          r.expectGdramX = true;
        } else {
          r.gdramX = val & 0x0f;
          r.gdramSub = 0;
          r.expectGdramX = false;
          r.target = 'gdram';
        }
        io.mark();
        return;
      }
      r.expectGdramX = false;

      if ((val & 0xe0) === 0x20) {
        r.extended = Boolean(val & 0x04);
        if (r.extended) r.graphic = Boolean(val & 0x02);
        io.mark();
        return;
      }
      if (!r.extended) {
        if (val === 0x01) {
          ddram.fill(0x20);
          r.ddramAddr = 0;
        } else if (val === 0x02 || val === 0x03) {
          r.ddramAddr = 0;
        } else if ((val & 0xf8) === 0x08) {
          r.displayOn = Boolean(val & 0x04);
        } else if (val & 0x80) {
          r.ddramAddr = val & 0x3f;
          r.target = 'ddram';
        }
        io.mark();
      }
    };

    const handleData = (val) => {
      r.expectGdramX = false;
      if (r.target === 'gdram') {
        const panelY = r.gdramY < 32 ? (r.gdramX < 8 ? r.gdramY : r.gdramY + 32) : r.gdramY;
        const byteCol = (r.gdramX & 7) * 2 + r.gdramSub;
        if (panelY < ST7920_H && byteCol < ST7920_STRIDE) {
          const at = panelY * ST7920_STRIDE + byteCol;
          if (gdram[at] !== val) { gdram[at] = val; cachedFrame = null; }
        }
        if (r.gdramSub === 0) {
          r.gdramSub = 1;
        } else {
          r.gdramSub = 0;
          r.gdramX = (r.gdramX + 1) & 0x0f;
        }
        io.mark();
        return;
      }
      ddram[r.ddramAddr & 0x3f] = val;
      r.ddramAddr = (r.ddramAddr + 1) & 0x3f;
      io.mark();
    };

    const hasRs = io.has('rs');
    const onByte = (b) => {
      if (b === null || b === undefined) return;
      /* ST7920 原生片选 rs 为高电平有效；未接时默认常选通 */
      if (hasRs && io.level('rs') !== 1) return;
      /* 同步字节 11111_RW_RS_0（bit3=1），与半字节数据 xxxx_0000（bit3=0）永不冲突 */
      if ((b & 0xf9) === 0xf8) {
        syncMode = b;
        hiNibble = null;
        return;
      }
      if (syncMode !== 0xf8 && syncMode !== 0xfa) return;
      if (hiNibble === null) {
        hiNibble = b & 0xf0;
        return;
      }
      const val = hiNibble | ((b >> 4) & 0x0f);
      hiNibble = null;
      if (syncMode === 0xf8) handleCommand(val);
      else handleData(val);
    };

    io.spi({
      byte: onByte,
      select: (selected) => { if (!selected) resetPacket(); },
    });
    if (io.has('rs')) io.onPin('rs', (level) => { if (level === 0) resetPacket(); });
    if (io.has('rst')) io.onPin('rst', (level) => { if (level === 0) resetAll(); });

    const stride = Math.ceil(width / 8);
    const partialOut = width !== ST7920_W || height !== ST7920_H ? new Uint8Array(stride * height) : null;
    const buildFrame = () => {
      if (cachedFrame === null) {
        let bytes = gdram;
        if (partialOut) {
          bytes = partialOut;
          for (let y = 0; y < height; y++) {
            const from = y * ST7920_STRIDE;
            bytes.set(gdram.subarray(from, from + stride), y * stride);
          }
        }
        cachedFrame = encodeFrame({ format: 'mono1-msb-rows', width, height, bytes });
      }
      return { ...cachedFrame };
    };

    const ddramText = () => Buffer.from(ddram).toString('latin1').replace(/[^\x20-\x7e]/g, ' ').trimEnd();
    const frames = framePublisher(buildFrame, () => ({ on: r.graphic || r.displayOn, graphic: r.graphic }));

    return {
      state: () => ({
        on: r.graphic || r.displayOn,
        graphic: r.graphic,
        extended: r.extended,
        ddram: ddramText(),
        frames: frames.count(),
        frame: frames.current(),
      }),
      publish: frames.publish,
      power: (on) => { if (!on) resetAll(); },
    };
  },
};

/* ================================================================
 *  2. UC1701 (JLX12864G) — 128x64 SPI 点阵液晶
 * ================================================================ */
const UC1701_RAM_W = 132;
const UC1701_ARGC = new Uint8Array(256);
for (const op of [0x81, 0xac, 0xad, 0xf8, 0xfa]) UC1701_ARGC[op] = 1;
const EMPTY_ARGS = [];

export const uc1701 = {
  type: 'uc1701',
  chips: ['UC1701', 'UC1701X'],
  needs: ['spi'],
  pins: ['mosi', 'sck', 'dc'],
  optionalPins: ['cs', 'rst'],
  observations: observe({
    boolean: 'on inverted allOn segRemap comRemap',
    number: 'contrast startLine frames frame.width frame.height',
    object: 'frame',
    string: 'frame.format frame.sha256 frame.data',
  }),
  params: {
    width: int(16, 128, 128),
    height: int(8, 64, 64),
    xOffset: int(0, UC1701_RAM_W - 16, 0),
  },
  checkParams({ width, xOffset }) {
    if (width + xOffset > UC1701_RAM_W) {
      return `panel width ${width} at column offset ${xOffset} does not fit the ${UC1701_RAM_W}-column UC1701 RAM`;
    }
    return null;
  },
  create(io) {
    const { width, height, xOffset } = io.params;
    const ram = new Uint8Array(UC1701_RAM_W * 8);
    const stride = Math.ceil(width / 8);
    const frameOut = new Uint8Array(stride * height);
    const fresh = () => ({
      col: 0, page: 0, startLine: 0, contrast: 0x20,
      on: false, inverted: false, allOn: false, segRemap: false, comRemap: false,
    });
    let r = fresh();
    let pendingOp = -1;
    let pendingNeed = 0;
    const args = [];
    let cachedFrame = null;

    const mappingKey = () => r.startLine | (Number(r.segRemap) << 6) | (Number(r.comRemap) << 7);

    const softReset = () => {
      const before = mappingKey();
      r = fresh();
      pendingOp = -1;
      pendingNeed = 0;
      args.length = 0;
      if (mappingKey() !== before) cachedFrame = null;
      io.mark();
    };

    const run = (op, a) => {
      const before = mappingKey();
      if (op <= 0x0f) r.col = (r.col & 0xf0) | (op & 0x0f);
      else if (op >= 0x10 && op <= 0x1f) r.col = (r.col & 0x0f) | ((op & 0x0f) << 4);
      else if (op >= 0x40 && op <= 0x7f) r.startLine = op & 0x3f;
      else if (op === 0x81) r.contrast = a[0] & 0x3f;
      else if (op === 0xa0 || op === 0xa1) r.segRemap = Boolean(op & 1);
      else if (op === 0xa4 || op === 0xa5) r.allOn = Boolean(op & 1);
      else if (op === 0xa6 || op === 0xa7) r.inverted = Boolean(op & 1);
      else if (op === 0xae || op === 0xaf) r.on = Boolean(op & 1);
      else if (op >= 0xb0 && op <= 0xb7) r.page = op & 7;
      else if (op >= 0xc0 && op <= 0xcf) r.comRemap = Boolean(op & 8);
      else if (op === 0xe2) { softReset(); return; }
      if (mappingKey() !== before) cachedFrame = null;
      io.mark();
    };

    const command = (byte) => {
      if (pendingOp < 0) {
        const need = UC1701_ARGC[byte];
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
      if (r.page < 8 && r.col < UC1701_RAM_W) {
        const at = r.page * UC1701_RAM_W + r.col;
        if (ram[at] !== byte) { ram[at] = byte; cachedFrame = null; }
      }
      if (r.col < UC1701_RAM_W - 1) r.col++;
      io.mark();
    };

    const hardReset = () => { ram.fill(0); r = fresh(); pendingOp = -1; pendingNeed = 0; args.length = 0; cachedFrame = null; io.mark(); };
    dcSpi(io, { command, data, reset: softReset });

    const buildFrame = () => {
      if (cachedFrame === null) {
        const out = frameOut;
        const comRemap = r.comRemap;
        const segRemap = r.segRemap;
        const startLine = r.startLine;
        const revBase = UC1701_RAM_W - 1 - xOffset;
        const full = width >> 3;
        const tail = width & 7;
        for (let y = 0; y < height; y++) {
          const row = comRemap ? y : height - 1 - y;
          const line = (row + startLine) & 63;
          const pageBase = (line >> 3) * UC1701_RAM_W;
          const bitMask = 1 << (line & 7);
          let o = y * stride;
          if (segRemap) {
            let col = pageBase + revBase;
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
          } else {
            let col = pageBase + xOffset;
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
          }
        }
        cachedFrame = encodeFrame({ format: 'mono1-msb-rows', width, height, bytes: out });
      }
      return { ...cachedFrame };
    };

    const frames = framePublisher(buildFrame, () => ({ on: r.on, inverted: r.inverted, allOn: r.allOn }));
    return {
      state: () => ({
        on: r.on,
        inverted: r.inverted,
        allOn: r.allOn,
        segRemap: r.segRemap,
        comRemap: r.comRemap,
        contrast: r.contrast,
        startLine: r.startLine,
        frames: frames.count(),
        frame: frames.current(),
      }),
      publish: frames.publish,
      power: (on) => { if (!on) hardReset(); },
    };
  },
};

export const MONO_LCD_DEVICES = [st7920, uc1701];
