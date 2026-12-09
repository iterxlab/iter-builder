/**
 * [INPUT]: 依赖 ../define 的 address、int、noArgs、observe；协议依据公开数据手册：
 *          XPTEK XPT2046 / TI TSC2046（ADS7843 兼容）、FocalTech FT6236 / FT6336U / FT6206（I2C 0x38）、Goodix GT911 Programming Guide（I2C 0x5D/0x14，16 位大端寄存器）。
 * [OUTPUT]: 对外提供 xpt2046、ft6236、gt911 及汇总数组 TOUCH_DEVICES。
 * [POS]: sim/devices/input 的三大触摸控制器模型：
 *        - xpt2046（SPI 电阻触摸）：8 位控制字（0x90 Y / 0xD0 X / 0xB0 Z1 / 0xC0 Z2，兼容 24 时钟单次与 16 时钟流水线读写），返回 12 位 ADC 值（1 位 BUSY=0 + 12 位数据 + 3 位 0），支持可选低有效 penirq。
 *        - ft6236（I2C 0x38 电容触摸）：0x02 TD_STATUS、0x03..0x06 X/Y 高低字节与事件标志（Press Down / Lift Up / Contact / No Event）、0x07 压力、0xA3 芯片 ID（0x36）、0xA8 厂商 ID（0x11），可选低脉冲 int 与低复位 rst。
 *        - gt911（I2C 0x5D/0x14 电容触摸）：16 位大端寄存器寻址，0x8140..0x8143 产品 ID "911\0"、0x814E 状态字节（bit7 缓冲就绪 + 低 4 位触点数，写 0 清缓冲并释放 int）、0x814F..0x8157 触点坐标（小端 X/Y/Size），支持可选 int 与 rst（RST 上升沿若 MCU 主动驱动 INT 可切换 0x14/0x5D）。
 *        三者均提供标准 touch({x, y, pressure?} | {pressed}) 与 release 动作、统一校验器与可观测状态，不改写 index.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, int, noArgs, observe } from '../define.mjs';

function validateTouch(maxPressure) {
  return (args, params) => {
    const hasX = args.x !== undefined;
    const hasY = args.y !== undefined;
    const hasPressed = args.pressed !== undefined;
    const hasPressure = args.pressure !== undefined;
    if (!hasX && !hasY && !hasPressed) return 'touch requires "x" and "y", or "pressed"';
    if (hasX !== hasY) return 'both "x" and "y" must be provided together';
    if (hasPressed && typeof args.pressed !== 'boolean') return `"pressed" must be a boolean, got ${JSON.stringify(args.pressed)}`;
    if (hasX) {
      if (typeof args.x !== 'number' || !Number.isFinite(args.x) || args.x < 0 || args.x >= params.width) {
        return `"x" must be a number in 0..${params.width - 1}, got ${JSON.stringify(args.x)}`;
      }
      if (typeof args.y !== 'number' || !Number.isFinite(args.y) || args.y < 0 || args.y >= params.height) {
        return `"y" must be a number in 0..${params.height - 1}, got ${JSON.stringify(args.y)}`;
      }
    }
    if (hasPressure) {
      if (typeof args.pressure !== 'number' || !Number.isFinite(args.pressure) || args.pressure < 0 || args.pressure > maxPressure) {
        return `"pressure" must be a number in 0..${maxPressure}, got ${JSON.stringify(args.pressure)}`;
      }
    }
    return null;
  };
}

const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));

/* ================================================================
 *  1. XPT2046 — SPI 电阻触摸控制器
 * ================================================================ */
const packAdc12 = (code12, mode8) => {
  const value = mode8 ? (code12 & 0xff0) : (code12 & 0xfff);
  const shifted = value << 3; // bit15 = 0 (BUSY), bits14..3 = D11..D0, bits2..0 = 0
  return [(shifted >> 8) & 0x7f, shifted & 0xf8];
};

export const xpt2046 = {
  type: 'xpt2046',
  chips: ['XPT2046', 'TSC2046', 'ADS7843'],
  needs: ['spi'],
  pins: ['mosi', 'sck', 'cs'],
  optionalPins: ['miso', 'penirq'],
  actions: ['touch', 'release'],
  validate: {
    touch: validateTouch(4095),
    release: noArgs,
  },
  params: {
    width: int(2, 4096, 4096),
    height: int(2, 4096, 4096),
    xMin: int(0, 4095, 0),
    xMax: int(0, 4095, 4095),
    yMin: int(0, 4095, 0),
    yMax: int(0, 4095, 4095),
  },
  observations: observe({
    boolean: 'pressed penirq',
    number: 'x y pressure adcX adcY adcZ1 adcZ2 touches reads lastControl',
  }),
  create(io) {
    const { width, height, xMin, xMax, yMin, yMax } = io.params;
    let pressed = false;
    let x = 0;
    let y = 0;
    let pressure = 0;
    let touches = 0;
    let reads = 0;
    let lastControl = 0;
    let penirqEnabled = true;
    let outLen = 0; let out0 = 0; let out1 = 0;
    const hasPenirq = io.has('penirq');

    if (hasPenirq) io.wirePull('penirq', 1);

    const scaleAxis = (pos, span, minVal, maxVal) => clampInt(minVal + (pos / (span - 1)) * (maxVal - minVal), 0, 4095);
    const adcX = () => (pressed ? scaleAxis(x, width, xMin, xMax) : 0);
    const adcY = () => (pressed ? scaleAxis(y, height, yMin, yMax) : 0);
    /* Z1 + 4095 - Z2 === pressure（兼顾 XPT2046_Touchscreen 与 R_touch 公式 Z2 > Z1 > 0） */
    const adcZ1 = () => (pressed ? clampInt(Math.max(1, Math.round(pressure / 2)), 1, 4095) : 0);
    const adcZ2 = () => {
      if (!pressed) return 4095;
      const p = clampInt(Math.max(1, pressure), 1, 4095);
      const z1 = adcZ1();
      return clampInt(4095 - (p - z1), 0, 4095);
    };

    const penirqActive = () => pressed && penirqEnabled;
    const syncPenirq = () => {
      if (hasPenirq) io.drive('penirq', penirqActive() ? 0 : null);
    };

    const sampleChannel = (ctrl) => {
      const ch = (ctrl >> 4) & 7;
      switch (ch) {
        case 0b101: return adcX(); // 0xD0: X-position
        case 0b001: return adcY(); // 0x90: Y-position
        case 0b011: return adcZ1(); // 0xB0: Z1 pressure
        case 0b100: return adcZ2(); // 0xC0: Z2 pressure
        case 0b000:
        case 0b111:
        case 0b010: return 2048; // Temp0 / Temp1 / VBAT nominal
        default: return 0; // AUX
      }
    };

    io.spi({
      clock: { cpha: 0, cpol: 0 },
      select(on) {
        if (!on) outLen = 0;
      },
      next: () => (outLen > 0 ? out0 : 0x00),
      byte(mosi) {
        let miso = 0x00;
        if (outLen > 0) {
          miso = out0;
          out0 = out1;
          outLen--;
        }
        if (mosi !== null && mosi !== undefined && (mosi & 0x80)) {
          lastControl = mosi;
          penirqEnabled = (mosi & 0x01) === 0;
          const code = sampleChannel(mosi);
          const value = (mosi & 0x08) ? (code & 0xff0) : (code & 0xfff);
          const shifted = value << 3;
          out0 = (shifted >> 8) & 0x7f;
          out1 = shifted & 0xf8;
          outLen = 2;
          reads++;
          syncPenirq();
          io.mark();
        }
        return miso;
      },
    });

    const applyRelease = () => {
      const was = pressed;
      pressed = false;
      pressure = 0;
      syncPenirq();
      if (was) io.emit('release', { x, y });
      io.mark();
    };

    const applyTouch = (args) => {
      if (args.x !== undefined) x = Math.round(args.x);
      if (args.y !== undefined) y = Math.round(args.y);
      const nextPressed = args.pressed ?? true;
      if (!nextPressed) { applyRelease(); return; }
      const was = pressed;
      pressed = true;
      pressure = args.pressure !== undefined ? Math.round(args.pressure) : (was && pressure > 0 ? pressure : 1000);
      if (!was) touches++;
      syncPenirq();
      io.emit('touch', { x, y, pressure, touches });
      io.mark();
    };

    return {
      state: () => ({
        pressed,
        penirq: penirqActive(),
        x,
        y,
        pressure,
        adcX: adcX(),
        adcY: adcY(),
        adcZ1: adcZ1(),
        adcZ2: adcZ2(),
        touches,
        reads,
        lastControl,
      }),
      power(on) {
        outQueue = [];
        if (on) { penirqEnabled = true; syncPenirq(); }
      },
      actions: {
        touch: applyTouch,
        release: applyRelease,
      },
    };
  },
};

/* ================================================================
 *  2. FT6236 — FocalTech I2C 0x38 电容触摸控制器
 * ================================================================ */
const FT_EVENT = { DOWN: 0, UP: 1, CONTACT: 2, NONE: 3 };

export const ft6236 = {
  type: 'ft6236',
  chips: ['FT6236', 'FT6236U', 'FT6336', 'FT6336U', 'FT6206'],
  needs: ['i2c'],
  pins: ['sda', 'scl'],
  optionalPins: ['int', 'rst'],
  actions: ['touch', 'release'],
  validate: {
    touch: validateTouch(255),
    release: noArgs,
  },
  params: {
    address: address(0x38),
    width: int(1, 4095, 320),
    height: int(1, 4095, 480),
    chipId: int(0, 255, 0x36),
    vendorId: int(0, 255, 0x11),
    intPulseUs: int(0, 100_000, 1000),
  },
  observations: observe({
    boolean: 'pressed intAsserted',
    number: 'x y pressure touchCount eventFlag threshold touches reads',
  }),
  create(io) {
    const { chipId, vendorId, intPulseUs } = io.params;
    const regs = new Uint8Array(256);
    let pressed = false;
    let x = 0;
    let y = 0;
    let pressure = 0;
    let eventFlag = FT_EVENT.NONE;
    let touches = 0;
    let reads = 0;
    let pointer = 0;
    let gotPointer = false;
    let readCounted = false;
    let intAsserted = false;
    let intTimer = null;

    if (io.has('int')) io.wirePull('int', 1);

    const clearInt = () => {
      intTimer?.();
      intTimer = null;
      intAsserted = false;
      if (io.has('int')) io.drive('int', null);
    };

    const pulseInt = () => {
      if (!io.has('int') || inReset()) return;
      intTimer?.();
      intTimer = null;
      intAsserted = true;
      io.drive('int', 0);
      if (intPulseUs > 0) {
        intTimer = io.after(intPulseUs, () => {
          intTimer = null;
          intAsserted = false;
          io.drive('int', null);
          io.mark();
        });
      }
    };

    const resetRegs = () => {
      regs.fill(0);
      regs[0x80] = 128; // TH_GROUP
      regs[0x88] = 6; // PERIODACTIVE
      regs[0xa3] = chipId;
      regs[0xa4] = 0x00; // G_MODE polling
      regs[0xa6] = 0x01; // FIRMID
      regs[0xa8] = vendorId;
      regs[0xaf] = 0x01; // RELEASE_CODE_ID
      regs[0xbc] = 0x01; // STATE
      pointer = 0;
      clearInt();
    };
    resetRegs();

    const inReset = () => io.has('rst') && io.level('rst') === 0;

    const readReg = (addr) => {
      if (!readCounted && addr >= 0x02 && addr <= 0x08) {
        readCounted = true;
        reads++;
        io.mark();
      }
      const px = clampInt(x, 0, 4095);
      const py = clampInt(y, 0, 4095);
      switch (addr) {
        case 0x00: return regs[0x00]; // DEV_MODE
        case 0x01: return 0x00; // GEST_ID
        case 0x02: return pressed ? 1 : 0; // TD_STATUS
        case 0x03: return ((eventFlag & 3) << 6) | ((px >> 8) & 0x0f); // P1_XH
        case 0x04: return px & 0xff; // P1_XL
        case 0x05: return (py >> 8) & 0x0f; // P1_YH (touchId=0)
        case 0x06: return py & 0xff; // P1_YL
        case 0x07: return pressed ? clampInt(pressure, 0, 255) : 0; // P1_WEIGHT
        case 0x08: return pressed ? 0x40 : 0x00; // P1_MISC
        case 0x09: return 0xc0; // P2_XH: no event
        case 0x0b: return 0xf0; // P2_YH: invalid touchId
        default: return regs[addr];
      }
    };

    const READ_ONLY = new Set([0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0xa3, 0xa6, 0xa8, 0xaf]);
    io.i2c(io.params.address, {
      accept: () => !inReset(),
      begin(write) {
        gotPointer = !write;
        readCounted = false;
      },
      write(byte) {
        if (!gotPointer) {
          gotPointer = true;
          pointer = byte & 0xff;
          return true;
        }
        if (!READ_ONLY.has(pointer)) {
          regs[pointer] = byte & 0xff;
          io.mark();
        }
        pointer = (pointer + 1) & 0xff;
        return true;
      },
      read() {
        const val = readReg(pointer);
        pointer = (pointer + 1) & 0xff;
        return val;
      },
    });

    if (io.has('rst')) {
      io.onPin('rst', (level) => {
        if (level === 0) resetRegs();
        io.mark();
      });
    }

    const applyRelease = () => {
      const was = pressed;
      pressed = false;
      pressure = 0;
      eventFlag = was ? FT_EVENT.UP : FT_EVENT.NONE;
      if (was) {
        pulseInt();
        io.emit('release', { x, y });
      }
      io.mark();
    };

    const applyTouch = (args) => {
      if (args.x !== undefined) x = Math.round(args.x);
      if (args.y !== undefined) y = Math.round(args.y);
      const nextPressed = args.pressed ?? true;
      if (!nextPressed) { applyRelease(); return; }
      const was = pressed;
      pressed = true;
      pressure = args.pressure !== undefined ? Math.round(args.pressure) : (was && pressure > 0 ? pressure : 128);
      eventFlag = was ? FT_EVENT.CONTACT : FT_EVENT.DOWN;
      if (!was) touches++;
      pulseInt();
      io.emit('touch', { x, y, pressure, touches });
      io.mark();
    };

    return {
      state: () => ({
        pressed,
        intAsserted,
        x,
        y,
        pressure,
        touchCount: pressed ? 1 : 0,
        eventFlag,
        threshold: regs[0x80],
        touches,
        reads,
      }),
      power(on) {
        if (on) resetRegs();
        else clearInt();
      },
      actions: {
        touch: applyTouch,
        release: applyRelease,
      },
    };
  },
};

/* ================================================================
 *  3. GT911 — Goodix I2C 16 位大端寄存器电容触摸控制器 (0x5D / 0x14)
 * ================================================================ */
const GT911_ADDRS = [0x5d, 0x14];
const PRODUCT_ID = [0x39, 0x31, 0x31, 0x00]; // "911\0"

export const gt911 = {
  type: 'gt911',
  chips: ['GT911'],
  needs: ['i2c'],
  pins: ['sda', 'scl'],
  optionalPins: ['int', 'rst'],
  actions: ['touch', 'release'],
  validate: {
    touch: validateTouch(4095),
    release: noArgs,
  },
  params: {
    address: { ...address(0x5d), check: (v) => GT911_ADDRS.includes(v), hint: '0x5d | 0x14' },
    width: int(1, 4095, 480),
    height: int(1, 4095, 320),
  },
  observations: observe({
    boolean: 'pressed bufferReady intAsserted',
    number: 'x y pressure touchCount address touches reads',
  }),
  create(io) {
    const { width, height } = io.params;
    const config = new Uint8Array(0x100);
    let currentAddr = io.params.address;
    let pressed = false;
    let x = 0;
    let y = 0;
    let pressure = 0;
    let bufferReady = false;
    let intAsserted = false;
    let touches = 0;
    let reads = 0;
    let commandReg = 0;
    let pointer = 0;
    let addrBytes = 0;
    let addrHi = 0;
    let readCounted = false;

    if (io.has('int')) io.wirePull('int', 1);

    const syncInt = () => {
      const want = bufferReady && !inReset();
      intAsserted = want;
      if (io.has('int')) io.drive('int', want ? 0 : null);
    };

    const inReset = () => io.has('rst') && io.level('rst') === 0;

    const resetRegs = () => {
      config.fill(0);
      config[0x47] = 0x41; // Config Version
      config[0x48] = width & 0xff;
      config[0x49] = (width >> 8) & 0xff;
      config[0x4a] = height & 0xff;
      config[0x4b] = (height >> 8) & 0xff;
      config[0x4c] = 5; // Touch Number
      config[0x4d] = 0x01; // MODULE_SWITCH1: falling-edge INT
      commandReg = 0;
      bufferReady = false;
      pointer = 0;
      addrBytes = 0;
      syncInt();
    };

    const readReg = (reg) => {
      if (!readCounted && reg >= 0x814e && reg <= 0x8157) {
        readCounted = true;
        reads++;
        io.mark();
      }
      if (reg >= 0x8047 && reg <= 0x80ff) return config[reg - 0x8000];
      if (reg === 0x8040) return commandReg;
      if (reg >= 0x8140 && reg <= 0x8143) return PRODUCT_ID[reg - 0x8140];
      if (reg === 0x8144) return 0x60; // Firmware version low
      if (reg === 0x8145) return 0x10; // Firmware version high
      if (reg === 0x8146) return config[0x48]; // X_COORD_RES low
      if (reg === 0x8147) return config[0x49]; // X_COORD_RES high
      if (reg === 0x8148) return config[0x4a]; // Y_COORD_RES low
      if (reg === 0x8149) return config[0x4b]; // Y_COORD_RES high
      if (reg === 0x814a) return 0x00; // Vendor ID
      if (reg === 0x814e) return (bufferReady ? 0x80 : 0x00) | (pressed ? 1 : 0);
      const px = clampInt(x, 0, 4095);
      const py = clampInt(y, 0, 4095);
      const size = pressed ? clampInt(pressure, 0, 4095) : 0;
      switch (reg) {
        case 0x814f: return 0x00; // Point 1 Track ID
        case 0x8150: return px & 0xff; // Point 1 X low
        case 0x8151: return (px >> 8) & 0xff; // Point 1 X high
        case 0x8152: return py & 0xff; // Point 1 Y low
        case 0x8153: return (py >> 8) & 0xff; // Point 1 Y high
        case 0x8154: return size & 0xff; // Point 1 Size low
        case 0x8155: return (size >> 8) & 0xff; // Point 1 Size high
        case 0x8156: return 0x00; // Reserved
        case 0x8157: return 0x00; // Point 2 Track ID
        default: return 0x00;
      }
    };

    const writeReg = (reg, byte) => {
      if (reg === 0x8040) {
        commandReg = byte;
        if (byte === 0x02) resetRegs();
        io.mark();
        return;
      }
      if (reg >= 0x8047 && reg <= 0x80ff) {
        config[reg - 0x8000] = byte;
        io.mark();
        return;
      }
      if (reg === 0x814e) {
        if ((byte & 0x80) === 0) {
          bufferReady = false;
          syncInt();
          io.mark();
        }
      }
    };

    const retarget = io.i2c(currentAddr, {
      accept: () => !inReset(),
      begin(write) {
        if (write) addrBytes = 0;
        readCounted = false;
      },
      write(byte) {
        if (addrBytes === 0) { addrHi = byte; addrBytes = 1; return true; }
        if (addrBytes === 1) { pointer = (addrHi << 8) | byte; addrBytes = 2; return true; }
        writeReg(pointer, byte);
        pointer = (pointer + 1) & 0xffff;
        return true;
      },
      read() {
        const val = readReg(pointer);
        pointer = (pointer + 1) & 0xffff;
        return val;
      },
    });

    resetRegs();

    if (io.has('rst')) {
      let prevRst = io.level('rst');
      io.onPin('rst', (level) => {
        if (level === 0) {
          resetRegs();
        } else if (prevRst === 0 && level === 1) {
          /* Goodix 复位选址时序：RST 上升沿若 MCU 主动驱动 INT=1 选 0x14，INT=0 选 0x5D；未驱动时保留配置地址 */
          const mcuInt = io.has('int') ? io.mcu('int').out : null;
          const nextAddr = mcuInt === 1 ? 0x14 : mcuInt === 0 ? 0x5d : io.params.address;
          if (nextAddr !== currentAddr) {
            currentAddr = nextAddr;
            retarget(currentAddr);
          }
          syncInt();
        }
        prevRst = level;
        io.mark();
      });
    }

    const applyRelease = () => {
      const was = pressed;
      pressed = false;
      pressure = 0;
      if (was) {
        bufferReady = true;
        syncInt();
        io.emit('release', { x, y });
      }
      io.mark();
    };

    const applyTouch = (args) => {
      if (args.x !== undefined) x = Math.round(args.x);
      if (args.y !== undefined) y = Math.round(args.y);
      const nextPressed = args.pressed ?? true;
      if (!nextPressed) { applyRelease(); return; }
      const was = pressed;
      pressed = true;
      pressure = args.pressure !== undefined ? Math.round(args.pressure) : (was && pressure > 0 ? pressure : 50);
      if (!was) touches++;
      bufferReady = true;
      syncInt();
      io.emit('touch', { x, y, pressure, touches });
      io.mark();
    };

    return {
      state: () => ({
        pressed,
        bufferReady,
        intAsserted,
        x,
        y,
        pressure,
        touchCount: pressed ? 1 : 0,
        address: currentAddr,
        touches,
        reads,
      }),
      power(on) {
        if (on) {
          currentAddr = io.params.address;
          retarget(currentAddr);
          resetRegs();
        } else {
          intAsserted = false;
          bufferReady = false;
        }
      },
      actions: {
        touch: applyTouch,
        release: applyRelease,
      },
    };
  },
};

export const TOUCH_DEVICES = [xpt2046, ft6236, gt911];
