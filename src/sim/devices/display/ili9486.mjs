/**
 * [INPUT]: ILITEK “a-Si TFT LCD Single Chip Driver, 320RGBx480 Resolution and 262K-color”,
 *          ILI9486 V0.01 §§7.1.3, 7.7.2, 8.1–8.2 and ILI9486L V0.06 §§7.1.3, 7.5.2, 8.1–8.2.
 * [OUTPUT]: ili9486 (named and default), a four-wire SPI display with RGB565BE frame events.
 * [POS]: Standalone sim/devices/display model. Panel initialization accepts analog tuning writes.
 *        spi16 selects a module with a 16-bit shift register ahead of the controller.
 * [PROTOCOL]: Update this header when changing the model, then check AGENTS.md.
 */
import { encodeFrame, framePublisher } from '../../world/frame.mjs';
import { dcSpi, flag, int, observe, oneOf } from '../define.mjs';

const WIDTH = 320;
const HEIGHT = 480;
const freshRegisters = () => ({
  on: false, sleep: true, inverted: false, idle: false, madctl: 0, colmod: 0x66,
  colStart: 0, colEnd: WIDTH - 1, rowStart: 0, rowEnd: HEIGHT - 1, col: 0, row: 0,
});
const rgb111 = (bits) => (bits & 4 ? 0xf800 : 0) | (bits & 2 ? 0x07e0 : 0) | (bits & 1 ? 0x001f : 0);
const RGB111_HI = Uint8Array.from({ length: 8 }, (_, b) => rgb111(b) >> 8);
const RGB111_LO = Uint8Array.from({ length: 8 }, (_, b) => rgb111(b) & 0xff);
const panelInit = (op) => (op >= 0xb0 && op <= 0xb7) || (op >= 0xc0 && op <= 0xc5)
  || (op >= 0xe0 && op <= 0xe2) || (op >= 0xf1 && op <= 0xf9);

export const ili9486 = {
  type: 'ili9486', chips: ['ILI9486', 'ILI9486L'],
  needs: ['spi'], pins: ['mosi', 'sck', 'dc'], optionalPins: ['cs', 'rst', 'miso'],
  params: {
    width: int(1, WIDTH, WIDTH), height: int(1, HEIGHT, HEIGHT),
    xOffset: int(0, WIDTH - 1, 0), yOffset: int(0, HEIGHT - 1, 0),
    mount: oneOf(['normal', 'flip-x', 'flip-y', 'flip-xy'], 'normal'), spi16: flag(false),
  },
  checkParams({ width, height, xOffset, yOffset }) {
    return width + xOffset > WIDTH || height + yOffset > HEIGHT
      ? 'panel width + xOffset must be <= 320 and height + yOffset must be <= 480' : null;
  },
  observations: observe({
    boolean: 'on sleep inverted bgr', number: 'madctl colmod pixelBytes frames unmodeled frame.width frame.height',
    object: 'frame', string: 'frame.format frame.sha256 frame.data',
  }, { pixelBytes: 'bytes' }),
  create(io) {
    const { width, height, xOffset, yOffset, mount, spi16 } = io.params;
    const gram = new Uint8Array(WIDTH * HEIGHT * 2);
    let r = freshRegisters();
    let op = -1;
    let isWriting = false;
    let count = 0;
    let value = 0;
    let p0 = 0;
    let highByte = null;
    let pixelBytes = 0;
    let unmodeled = 0;
    let cachedFrame = null;
    let mv = false;
    let invX = true;
    let invY = false;
    const syncMadctl = () => {
      mv = (r.madctl & 0x20) !== 0;
      invX = (r.madctl & 0x40) === 0;
      invY = (r.madctl & 0x80) !== 0;
    };

    function reset() {
      r = freshRegisters();
      syncMadctl();
      op = -1;
      isWriting = false;
      count = 0;
      highByte = null;
      cachedFrame = null;
      io.mark();
    }

    function report(reason, detail) {
      unmodeled++;
      io.emit('unmodeled', { reason, ...detail });
      io.mark();
    }

    function writePixelBytes(hi, lo) {
      // The glass origin is the first source output with MX set. MV exchanges
      // the address counters before the source and gate scan directions apply.
      let x = mv ? r.row : r.col;
      let y = mv ? r.col : r.row;
      if (invX) x = WIDTH - 1 - x;
      if (invY) y = HEIGHT - 1 - y;
      if (x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT) {
        const i = (y * WIDTH + x) << 1;
        if (gram[i] !== hi || gram[i + 1] !== lo) {
          gram[i] = hi;
          gram[i + 1] = lo;
          cachedFrame = null;
        }
      }
      if (++r.col > r.colEnd) {
        r.col = r.colStart;
        if (++r.row > r.rowEnd) r.row = r.rowStart;
      }
      pixelBytes += 2;
      io.mark();
    }

    function writePixel(word) {
      writePixelBytes((word >> 8) & 0xff, word & 0xff);
    }

    function command(byte) {
      op = byte;
      isWriting = byte === 0x2c || byte === 0x3c;
      count = 0;
      value = 0;
      switch (op) {
        case 0x01: reset(); return;
        case 0x10: case 0x11: r.sleep = op === 0x10; break;
        case 0x20: case 0x21: r.inverted = op === 0x21; break;
        case 0x28: case 0x29: r.on = op === 0x29; break;
        case 0x38: case 0x39:
          r.idle = op === 0x39;
          cachedFrame = null;
          break;
        case 0x2c:
          r.col = r.colStart;
          r.row = r.rowStart;
          return;
        case 0x00: case 0x13: // NOP and normal (full-screen) display mode
        case 0x2a: case 0x2b: case 0x36: case 0x3a: case 0x3c: return;
        default:
          if (!panelInit(op)) report('unmodeled command', { command: op });
          return;
      }
      io.mark();
    }

    function data(byte) {
      if (isWriting) {
        const format = r.colmod & 7;
        if (format === 5) {
          if (count === 0) { p0 = byte; count = 1; return; }
          count = 0;
          writePixelBytes(p0, byte);
          return;
        }
        if (format === 6) {
          value = (value << 8) | byte;
          if (++count < 3) return;
          const red = value >> 16;
          const green = (value >> 8) & 255;
          writePixel(((red >> 3) << 11) | ((green >> 2) << 5) | (byte >> 3));
          value = 0;
          count = 0;
          return;
        }
        if (format === 1) {
          writePixel(rgb111(byte >> 3));
          writePixel(rgb111(byte));
        }
        return;
      }
      if (op === 0x2a || op === 0x2b) {
        value = (value << 8) | byte;
        if (++count < 4) return;
        if (op === 0x2a) {
          r.col = r.colStart = value >>> 16;
          r.colEnd = value & 0xffff;
        } else {
          r.row = r.rowStart = value >>> 16;
          r.rowEnd = value & 0xffff;
        }
      } else if (op === 0x36) { r.madctl = byte; syncMadctl(); }
      else if (op === 0x3a) {
        r.colmod = byte;
        const m = byte & 7;
        if (m !== 1 && m !== 5 && m !== 6) report('unsupported pixel format', { colmod: byte });
      } else return;
      op = -1; // Register parameters latch once, on the last required byte.
      isWriting = false;
      io.mark();
    }

    const hasRst = io.has('rst');
    // Adapt the SPI peer before dcSpi dispatches a controller byte. The bridge
    // puts commands/parameters on D7..0 and RGB565 pixels on D15..0.
    function spi(peer) {
      io.spi({
        clock: { cpol: 'auto', cpha: 'cpol' },
        select() { highByte = null; },
        byte(byte, mode) {
          if (byte == null || (hasRst && io.level('rst') === 0)) return;
          if (mode === 1 || mode === 2) {
            highByte = null;
            report('SPI data must be sampled on the rising edge', { mode });
            return;
          }
          if (spi16) {
            if (highByte === null) { highByte = byte; return; }
            if (io.level('dc') === 1 && isWriting && (r.colmod & 7) === 5) peer.byte(highByte);
            highByte = null;
          }
          peer.byte(byte);
        },
      });
    }
    if (spi16) io.onPin('dc', () => { highByte = null; });
    dcSpi({ ...io, spi }, { command, data, reset });

    const flipX = mount === 'flip-x' || mount === 'flip-xy';
    const flipY = mount === 'flip-y' || mount === 'flip-xy';
    const rowBytes = width << 1;
    const gramStride = WIDTH << 1;
    const xOffBytes = xOffset << 1;
    const revXOffBytes = (WIDTH - 1 - xOffset) << 1;
    const directWhenActive = width === WIDTH && height === HEIGHT && !flipX && !flipY;
    let frameOut = null;
    function buildFrame() {
      if (!cachedFrame) {
        let bytes = gram;
        if (!directWhenActive || r.idle) {
          frameOut ??= new Uint8Array(height * rowBytes);
          bytes = frameOut;
          if (!r.idle && !flipX) {
            for (let y = 0; y < height; y++) {
              const srcY = flipY ? HEIGHT - 1 - yOffset - y : yOffset + y;
              const src = srcY * gramStride + xOffBytes;
              bytes.set(gram.subarray(src, src + rowBytes), y * rowBytes);
            }
          } else if (!r.idle) {
            for (let y = 0; y < height; y++) {
              const srcY = flipY ? HEIGHT - 1 - yOffset - y : yOffset + y;
              let src = srcY * gramStride + revXOffBytes;
              let dest = y * rowBytes;
              for (let x = 0; x < width; x++) {
                bytes[dest++] = gram[src];
                bytes[dest++] = gram[src + 1];
                src -= 2;
              }
            }
          } else if (!flipX) {
            for (let y = 0; y < height; y++) {
              const srcY = flipY ? HEIGHT - 1 - yOffset - y : yOffset + y;
              let src = srcY * gramStride + xOffBytes;
              let dest = y * rowBytes;
              for (let x = 0; x < width; x++) {
                const hi = gram[src];
                const lo = gram[src + 1];
                const bits = ((hi >> 5) & 4) | ((hi >> 1) & 2) | ((lo >> 4) & 1);
                bytes[dest++] = RGB111_HI[bits];
                bytes[dest++] = RGB111_LO[bits];
                src += 2;
              }
            }
          } else {
            for (let y = 0; y < height; y++) {
              const srcY = flipY ? HEIGHT - 1 - yOffset - y : yOffset + y;
              let src = srcY * gramStride + revXOffBytes;
              let dest = y * rowBytes;
              for (let x = 0; x < width; x++) {
                const hi = gram[src];
                const lo = gram[src + 1];
                const bits = ((hi >> 5) & 4) | ((hi >> 1) & 2) | ((lo >> 4) & 1);
                bytes[dest++] = RGB111_HI[bits];
                bytes[dest++] = RGB111_LO[bits];
                src -= 2;
              }
            }
          }
        }
        cachedFrame = encodeFrame({ format: 'rgb565be', width, height, bytes });
      }
      return { ...cachedFrame };
    }
    const frames = framePublisher(buildFrame, () => ({ on: r.on && !r.sleep, sleep: r.sleep, inverted: r.inverted, bgr: Boolean(r.madctl & 8) }));
    return {
      state: () => ({
        on: r.on, sleep: r.sleep, inverted: r.inverted, bgr: Boolean(r.madctl & 8),
        madctl: r.madctl, colmod: r.colmod, pixelBytes, frames: frames.count(), frame: frames.current(), unmodeled,
      }),
      publish: frames.publish,
      power(on) { if (!on) { gram.fill(0); reset(); } },
    };
  },
};

export default ili9486;
