/**
 * [INPUT]: 依赖 ../define 的 dcSpi、int、num、observe，../../world/frame 的 encodeFrame/framePublisher；
 *          命令集依据 UltraChip UC8151C/UC8151D（IL0373）三色电子纸数据手册与 Fitipower JD79667 四色电子纸公开规格。
 * [OUTPUT]: 对外提供 uc8151、jd79667 及汇总数组 EPAPER_EXT_DEVICES。
 * [POS]: sim/devices/display 的多色 SPI 电子纸控制器：
 *        - uc8151（黑/白/红三色 SPI 电子纸）：0x10 DTM1（黑白层）与 0x13 DTM2（红色层），0x12 DRF 刷新后才将 RAM 落到面板并映射为 rgb565be（黑 0x0000、白 0xFFFF、红 0xF800）；
 *          支持 0x00 PSR（KW/R 黑白/三色模式、软复位）、0x02/0x04 POF/PON、0x07 DSLP（0xA5 深度休眠）、0x50 CDI（DDX[0] 极性，复位 0x97）、0x90/0x91/0x92 局部窗口，BUSY 低电平有效。
 *        - jd79667（黑/白/黄/红四色 2-bit/pixel SPI 电子纸）：0x10 DTM 顺序写入 2-bit 像素（00 黑、01 白、10 黄 0xFFE0、11 红 0xF800，每字节 4 像素高位在前），
 *          0x12 DRF 刷新落到面板并输出 rgb565be 标准帧，兼容 0x12 零参数与 0x12 0x00 单参数两种驱动写法，BUSY 低电平有效。
 *        两者均保留掉电后的面板墨水内容，写 RAM 掉电丢失；通过 framePublisher 发布标准 frame 事件并在刷新完成时发 refresh 事件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { encodeFrame, framePublisher } from '../../world/frame.mjs';
import { dcSpi, int, num, observe } from '../define.mjs';

const COLOR = {
  BLACK: 0x0000,
  WHITE: 0xffff,
  YELLOW: 0xffe0,
  RED: 0xf800,
};

/* ================================================================
 *  1. UC8151 / IL0373 — 黑/白/红三色 SPI 电子纸
 * ================================================================ */
export const uc8151 = {
  type: 'uc8151',
  chips: ['UC8151', 'UC8151C', 'UC8151D', 'IL0373'],
  needs: ['spi'],
  pins: ['mosi', 'sck', 'dc'],
  optionalPins: ['cs', 'rst', 'busy'],
  observations: observe({
    boolean: 'busy sleeping powerOn bwOnly',
    number: 'refreshes frames frame.width frame.height',
    object: 'frame',
    string: 'frame.format frame.sha256 frame.data',
  }),
  params: {
    width: int(8, 400, 128),
    height: int(1, 300, 296),
    refreshMs: num(0, 60000, 1500),
  },
  create(io) {
    const { width, height, refreshMs } = io.params;
    const xBytes = Math.ceil(width / 8);
    const size = xBytes * height;
    const panelBw = new Uint8Array(size).fill(0xff);
    const panelRed = new Uint8Array(size).fill(0xff);
    let ramBw = new Uint8Array(size).fill(0xff);
    let ramRed = new Uint8Array(size).fill(0xff);

    let psr = 0x0f; // KW/R=0 (B/W/Red), RST_N=1
    let cdi = 0x97; // DDX[0]=1 (DTM2=0 -> Red, DTM1=0 -> Black)
    let panelBwOnly = false;
    let panelDdx0 = true;
    let sleeping = false;
    let powerOn = false;
    let busy = false;
    let refreshes = 0;
    let cmd = null;
    let args = [];
    let ptr = 0;
    let partial = false;
    let ptl = { x0: 0, x1: xBytes - 1, y0: 0, y1: height - 1 };
    let px = 0;
    let py = 0;
    let cancelBusy = null;
    let cachedFrame = null;
    const frameBuf = new Uint8Array(width * height * 2);

    /* UC8151 BUSY_N 为低电平有效：0 = 忙，1 = 空闲 */
    const setBusy = (on) => {
      busy = on;
      if (io.has('busy')) io.drive('busy', on ? 0 : 1);
    };

    const buildFrame = () => {
      if (cachedFrame === null) {
        const out = frameBuf;
        let to = 0;
        if (panelBwOnly) {
          const whiteBit = panelDdx0 ? 1 : 0;
          for (let y = 0; y < height; y++) {
            const rowOff = y * xBytes;
            for (let bx = 0; bx < xBytes; bx++) {
              const b2 = panelRed[rowOff + bx];
              const rem = width - (bx << 3);
              const n = rem < 8 ? rem : 8;
              for (let k = 0; k < n; k++) {
                const v = ((b2 >> (7 - k)) & 1) === whiteBit ? 0xff : 0x00;
                out[to++] = v;
                out[to++] = v;
              }
            }
          }
        } else {
          const redBit = panelDdx0 ? 0 : 1;
          for (let y = 0; y < height; y++) {
            const rowOff = y * xBytes;
            for (let bx = 0; bx < xBytes; bx++) {
              const idx = rowOff + bx;
              const b1 = panelBw[idx];
              const b2 = panelRed[idx];
              const rem = width - (bx << 3);
              const n = rem < 8 ? rem : 8;
              for (let k = 0; k < n; k++) {
                const bit = 7 - k;
                if (((b2 >> bit) & 1) === redBit) {
                  out[to++] = 0xf8;
                  out[to++] = 0x00;
                } else if (((b1 >> bit) & 1) === 0) {
                  out[to++] = 0x00;
                  out[to++] = 0x00;
                } else {
                  out[to++] = 0xff;
                  out[to++] = 0xff;
                }
              }
            }
          }
        }
        cachedFrame = encodeFrame({ format: 'rgb565be', width, height, bytes: out });
      }
      return { ...cachedFrame };
    };

    const commitRefresh = () => {
      panelBw.set(ramBw);
      panelRed.set(ramRed);
      panelBwOnly = Boolean(psr & 0x20);
      panelDdx0 = Boolean(cdi & 0x10);
      refreshes++;
      cachedFrame = null;
      io.mark();
      io.emit('refresh', { refreshes, frame: buildFrame() });
    };

    const triggerRefresh = () => {
      if (cancelBusy) { cancelBusy(); cancelBusy = null; }
      if (refreshMs <= 0) {
        setBusy(false);
        commitRefresh();
        return;
      }
      setBusy(true);
      io.mark();
      cancelBusy = io.after(refreshMs * 1000, () => {
        cancelBusy = null;
        setBusy(false);
        commitRefresh();
      });
    };

    const writeRamByte = (ram, b) => {
      if (partial) {
        if (py >= 0 && py < height && px >= 0 && px < xBytes) ram[py * xBytes + px] = b;
        if (++px > ptl.x1) { px = ptl.x0; if (++py > ptl.y1) py = ptl.y0; }
        return;
      }
      if (ptr < size) ram[ptr++] = b;
    };

    const resetRegs = () => {
      if (cancelBusy) { cancelBusy(); cancelBusy = null; }
      psr = 0x0f;
      cdi = 0x97;
      sleeping = false;
      powerOn = false;
      partial = false;
      ptl = { x0: 0, x1: xBytes - 1, y0: 0, y1: height - 1 };
      cmd = null;
      args = [];
      ptr = 0;
      setBusy(false);
      io.mark();
    };

    const command = (b) => {
      if (sleeping) return;
      cmd = b;
      args = [];
      switch (b) {
        case 0x02: powerOn = false; io.mark(); break;
        case 0x04: powerOn = true; io.mark(); break;
        case 0x10:
        case 0x13:
          ptr = 0;
          px = ptl.x0;
          py = ptl.y0;
          break;
        case 0x11: cmd = null; break;
        case 0x12: triggerRefresh(); break;
        case 0x91: partial = true; break;
        case 0x92: partial = false; break;
        default: break;
      }
    };

    const data = (b) => {
      if (sleeping) return;
      if (cmd === 0x10) { writeRamByte(ramBw, b); return; }
      if (cmd === 0x13) { writeRamByte(ramRed, b); return; }
      if (cmd === 0x00) {
        if (args.length === 0) {
          psr = b;
          if ((b & 1) === 0) resetRegs();
          else io.mark();
        }
        args.push(b);
        return;
      }
      if (cmd === 0x07) {
        if (b === 0xa5) { sleeping = true; powerOn = false; io.mark(); }
        return;
      }
      if (cmd === 0x50) {
        if (args.length === 0) cdi = b;
        args.push(b);
        return;
      }
      if (cmd === 0x90) {
        args.push(b);
        if (args.length === 7) {
          const x0 = Math.min(xBytes - 1, (args[0] & 0xf8) >> 3);
          const x1 = Math.min(xBytes - 1, (args[1] | 0x07) >> 3);
          const y0 = Math.min(height - 1, ((args[2] & 1) << 8) | args[3]);
          const y1 = Math.min(height - 1, ((args[4] & 1) << 8) | args[5]);
          ptl = { x0: Math.min(x0, x1), x1: Math.max(x0, x1), y0: Math.min(y0, y1), y1: Math.max(y0, y1) };
          args = [];
        }
      }
    };

    dcSpi(io, { command, data, reset: resetRegs });
    setBusy(false);

    const frames = framePublisher(buildFrame, () => ({ refreshes, busy, sleeping }));
    return {
      state: () => ({
        busy,
        sleeping,
        powerOn,
        bwOnly: Boolean(psr & 0x20),
        refreshes,
        frames: frames.count(),
        frame: frames.current(),
      }),
      publish: frames.publish,
      power: (on) => {
        if (on) { resetRegs(); return; }
        if (cancelBusy) { cancelBusy(); cancelBusy = null; }
        ramBw = new Uint8Array(size).fill(0xff);
        ramRed = new Uint8Array(size).fill(0xff);
        busy = false;
        powerOn = false;
        cmd = null;
      },
    };
  },
};

/* ================================================================
 *  2. JD79667 — 黑/白/黄/红四色 2-bit/pixel SPI 电子纸
 * ================================================================ */
const PALETTE_4 = Uint16Array.from([COLOR.BLACK, COLOR.WHITE, COLOR.YELLOW, COLOR.RED]);

export const jd79667 = {
  type: 'jd79667',
  chips: ['JD79667'],
  needs: ['spi'],
  pins: ['mosi', 'sck', 'dc'],
  optionalPins: ['cs', 'rst', 'busy'],
  observations: observe({
    boolean: 'busy sleeping powerOn',
    number: 'refreshes frames frame.width frame.height',
    object: 'frame',
    string: 'frame.format frame.sha256 frame.data',
  }),
  params: {
    width: int(4, 400, 128),
    height: int(1, 400, 296),
    refreshMs: num(0, 60000, 1500),
  },
  create(io) {
    const { width, height, refreshMs } = io.params;
    const xBytes = Math.ceil(width / 4);
    const size = xBytes * height;
    /* 初始面板与显存全白（0b01_01_01_01 = 0x55） */
    const panel = new Uint8Array(size).fill(0x55);
    let ram = new Uint8Array(size).fill(0x55);

    let sleeping = false;
    let powerOn = false;
    let busy = false;
    let refreshes = 0;
    let cmd = null;
    let ptr = 0;
    let cancelBusy = null;
    let cachedFrame = null;
    const frameBuf = new Uint8Array(width * height * 2);

    /* JD79667 BUSY_N 低电平有效：0 = 忙，1 = 空闲 */
    const setBusy = (on) => {
      busy = on;
      if (io.has('busy')) io.drive('busy', on ? 0 : 1);
    };

    const buildFrame = () => {
      if (cachedFrame === null) {
        const out = frameBuf;
        let to = 0;
        for (let y = 0; y < height; y++) {
          const rowOff = y * xBytes;
          for (let bx = 0; bx < xBytes; bx++) {
            const packed = panel[rowOff + bx];
            const rem = width - (bx << 2);
            const n = rem < 4 ? rem : 4;
            for (let k = 0; k < n; k++) {
              const word = PALETTE_4[(packed >> (6 - (k << 1))) & 3];
              out[to++] = word >> 8;
              out[to++] = word & 0xff;
            }
          }
        }
        cachedFrame = encodeFrame({ format: 'rgb565be', width, height, bytes: out });
      }
      return { ...cachedFrame };
    };

    const commitRefresh = () => {
      panel.set(ram);
      refreshes++;
      cachedFrame = null;
      io.mark();
      io.emit('refresh', { refreshes, frame: buildFrame() });
    };

    const triggerRefresh = () => {
      if (cancelBusy) { cancelBusy(); cancelBusy = null; }
      if (refreshMs <= 0) {
        setBusy(false);
        commitRefresh();
        return;
      }
      setBusy(true);
      io.mark();
      cancelBusy = io.after(refreshMs * 1000, () => {
        cancelBusy = null;
        setBusy(false);
        commitRefresh();
      });
    };

    const resetRegs = () => {
      if (cancelBusy) { cancelBusy(); cancelBusy = null; }
      sleeping = false;
      powerOn = false;
      cmd = null;
      ptr = 0;
      setBusy(false);
      io.mark();
    };

    const command = (b) => {
      if (sleeping) return;
      cmd = b;
      switch (b) {
        case 0x02: powerOn = false; io.mark(); break;
        case 0x04: powerOn = true; io.mark(); break;
        case 0x10: ptr = 0; break;
        case 0x12: triggerRefresh(); break;
        default: break;
      }
    };

    const data = (b) => {
      if (sleeping) return;
      if (cmd === 0x10) {
        if (ptr < size) ram[ptr++] = b;
        return;
      }
      if (cmd === 0x07 && b === 0xa5) {
        sleeping = true;
        powerOn = false;
        io.mark();
      }
    };

    dcSpi(io, { command, data, reset: resetRegs });
    setBusy(false);

    const frames = framePublisher(buildFrame, () => ({ refreshes, busy, sleeping }));
    return {
      state: () => ({
        busy,
        sleeping,
        powerOn,
        refreshes,
        frames: frames.count(),
        frame: frames.current(),
      }),
      publish: frames.publish,
      power: (on) => {
        if (on) { resetRegs(); return; }
        if (cancelBusy) { cancelBusy(); cancelBusy = null; }
        ram = new Uint8Array(size).fill(0x55);
        busy = false;
        powerOn = false;
        cmd = null;
      },
    };
  },
};

export const EPAPER_EXT_DEVICES = [uc8151, jd79667];
