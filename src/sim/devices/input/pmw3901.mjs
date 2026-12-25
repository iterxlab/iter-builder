/**
 * [INPUT]: 依赖 ../define。寄存器表与复位值依据 PixArt《PMW3901MB Product Datasheet》V1.00（2017-03-20）页脚 29 的 Table 9、Table 10；
 *          引脚与时序依据 V1.40（2019-01-28）p.2（NRESET、MOTION 低有效）、p.4（MOTION 有高低输出电平，推挽）、p.5（复位后 50 ms 才有有效运动数据；SCLK 下降沿后输出、上升沿采样）。
 *          公开的 PMW3901 手册都删掉了串口格式与寄存器说明。这部分取自同门 PAW3335DB-TZDU 数据手册 V1.11（同地址、同名寄存器）：
 *          p.25–26（地址 7 位，最高位 1 写 0 读）、p.33（MOT = bit 7；读 Motion 冻结增量，写任意值清除运动数据）、p.23 与 p.40（0x3A 写 0x5A 复位，0x3B 写 0xB6 关断，关断后只认复位）。
 * [OUTPUT]: 对外提供 pmw3901 设备定义。
 * [POS]: sim/devices/input 的光流传感器。
 *        突发读（0x16）不支持：PMW3901 三个公开版本都没有字节顺序，同门手册的顺序不能当它的依据；读它计 unmodeled，送出 0。
 *        不建模（计 unmodeled）：原始图像、快门、观察寄存器与 Orientation；Table 10 以外的调优寄存器。Table 10 里的写入接受但没有效果，0x7F 的含义手册没写，不当页选择。
 *        场景的 dx、dy 是还没被读走的位移，读 Motion 时交出；跨复位保留，因为它描述的是外面的运动。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, inputs, int, observe } from '../define.mjs';

const REG = { motion: 0x02, deltaXL: 0x03, deltaYH: 0x06, squal: 0x07, burst: 0x16, reset: 0x3a, shutdown: 0x3b };
const IDENTITY = { 0x00: 0x49, 0x01: 0x00, 0x5f: 0xb6 };
const PERFORMANCE = new Set([0x7f, 0x61, 0x40, 0x41, 0x43, 0x45, 0x5b, 0x5f, 0x7b, 0x44, 0x4e]);
const RESET_KEY = 0x5a;
const SHUTDOWN_KEY = 0xb6;
const MOT = 0x80;
const VALID_MOTION_US = 50_000;

const counts = int(-32768, 32767, 0);
const SCENE = { dx: counts, dy: counts, squal: int(0, 255, 120), motion: flag(false) };
const SET = inputs(SCENE, {
  dx: ['counts', 'X movement not yet read by the firmware; handed over when it reads the Motion register.'],
  dy: ['counts', 'Y movement not yet read by the firmware; handed over when it reads the Motion register.'],
  squal: [null, 'Surface quality register value.'],
  motion: [null, 'Assert or clear the Motion status bit without changing the counts. A non-zero dx or dy asserts it by itself.'],
});
const bytesOf = (value) => [value & 0xff, (value >> 8) & 0xff];

export const pmw3901 = {
  type: 'pmw3901', chips: ['PMW3901', 'PMW3901MB', 'PMW3901MB-TXQT'], needs: ['spi'], pins: ['mosi', 'miso', 'sck', 'cs'], optionalPins: ['rst', 'mot'], actions: ['set'],
  params: SCENE, setParams: SET,
  observations: observe({ number: 'dx dy squal reads writes bursts resets unmodeled', boolean: 'motion poweredDown' }, { dx: 'counts', dy: 'counts' }),
  create(io) {
    let { dx, dy, squal } = io.params;
    let motion = io.params.motion || dx !== 0 || dy !== 0;
    let frozen = [0, 0, 0, 0]; let valid = false; let poweredDown = false; let timer = null;
    let reads = 0; let writes = 0; let bursts = 0; let resets = 0; let unmodeled = 0;
    /* 一次片选内的串口状态：address 为 null 表示下一个字节是地址 */
    let address = null; let writing = false; let bursting = false; let out = 0; let lost = false;

    const note = (reason, data) => { unmodeled++; io.emit('unmodeled', { reason, ...data }); };
    const reported = () => motion && valid && !poweredDown;
    const syncPin = () => { if (io.has('mot')) io.drive('mot', reported() ? 0 : 1); io.mark(); };
    const inReset = () => io.has('rst') && io.level('rst') === 0;
    const boot = () => {
      timer?.(); valid = false; poweredDown = false; frozen = [0, 0, 0, 0];
      timer = io.after(VALID_MOTION_US, () => { timer = null; valid = true; syncPin(); });
      syncPin();
    };
    const clearMotion = () => { motion = false; dx = 0; dy = 0; syncPin(); };
    const readMotion = () => {
      const status = reported() ? MOT : 0;
      frozen = status ? [...bytesOf(dx), ...bytesOf(dy)] : [0, 0, 0, 0];
      if (status) clearMotion();
      return status;
    };
    const read = (reg) => {
      reads++;
      if (reg === REG.burst) { bursts++; bursting = true; note('motion burst is not supported: the PMW3901 data sheet does not publish its byte order', { register: reg }); return 0; }
      if (reg === REG.motion) return readMotion();
      if (reg >= REG.deltaXL && reg <= REG.deltaYH) return frozen[reg - REG.deltaXL];
      if (reg === REG.squal) return squal;
      if (reg in IDENTITY) return IDENTITY[reg];
      note('register without a published description; reads 0', { register: reg });
      return 0;
    };
    const write = (reg, value) => {
      writes++;
      if (reg === REG.reset && value === RESET_KEY) { resets++; boot(); }
      else if (reg === REG.shutdown && value === SHUTDOWN_KEY) { poweredDown = true; syncPin(); }
      else if (reg === REG.motion) { frozen = [0, 0, 0, 0]; clearMotion(); }
      else if (!PERFORMANCE.has(reg)) note('write without a published effect', { register: reg, value });
    };
    io.spi({
      clock: { cpol: 'auto', cpha: 'cpol' },
      select() { address = null; bursting = false; lost = false; },
      next: () => (address !== null && !writing && !lost && !inReset() && !poweredDown ? out : undefined),
      byte(b, mode) {
        if (lost || inReset()) return undefined;
        if (b === null || mode === 1 || mode === 2) { lost = true; note('SPI needs MOSI data in mode 0 or 3', { mode }); return undefined; }
        if (address === null) {
          address = b & 0x7f; writing = (b & 0x80) !== 0;
          if (!writing && !poweredDown) out = read(address);
          return undefined;
        }
        const reg = address;
        if (bursting) return 0;
        address = null;
        if (!writing) return poweredDown ? undefined : out;
        if (!poweredDown || reg === REG.reset) write(reg, b);
        return undefined;
      },
    });
    if (io.has('rst')) io.onPin('rst', (level) => { if (level === 0) { timer?.(); timer = null; valid = false; syncPin(); } else { resets++; boot(); } });
    boot();
    return {
      state: () => ({ dx, dy, squal, motion: reported(), poweredDown, reads, writes, bursts, resets, unmodeled }),
      power(on) { if (on) boot(); else { timer?.(); timer = null; } },
      actions: {
        set(args) {
          dx = args.dx ?? dx; dy = args.dy ?? dy; squal = args.squal ?? squal;
          if (args.dx || args.dy) motion = true;
          motion = args.motion ?? motion;
          syncPin();
        },
      },
    };
  },
};
