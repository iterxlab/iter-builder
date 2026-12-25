/**
 * [INPUT]: 依赖 ../define。依据海栎创（Hynitron）《CST816S register declaration》（5 页，没有版本号）：p.1 手势、点数、坐标；p.2 ChipID / ProjID / FwVersion；
 *          pp.2–3 MotionMask 0xEC；p.3 IrqPulseWidth 0xED、NorScanPer 0xEE；pp.4–5 IrqCtl 0xFA；p.5 IOCtl 0xFD、DisAutoSleep 0xFE；
 *          《CST816D Data Sheet》V1.3：p.4 RST 低电平复位、复位与上电后初始化 100 ms；p.5 有触摸要上报才发中断；p.6 地址 0x15；pp.6–7 连续读写。《CST816S Datasheet》V1.4 同样内容。
 * [OUTPUT]: 对外提供 cst816d 设备定义（touch / release）。
 * [POS]: sim/devices/input 的单点电容触摸；FT6236、GT911 在 touch.mjs。CST816T 没有公开手册，不列入型号。
 *        手势由场景直接给（手册没有滑动距离与时间门限），码值按 p.1；双击要先开 EnDClick。
 *        未核实：寄存器说明只写 CST816S，CST816D 按同一张表；chipId 默认 0xB6 手册没给值；IrqCtl 的初值没写，没写过它时每次按下、移动、松开各发一个低脉冲。
 *        XposH 的高 4 位手册没有定义（没有“事件标志”），读出 0。
 *        不建模：待机与自动休眠（模型一直应答）；用到时计 unmodeled 的有休眠命令（手册没给寄存器）、中断测试、IRQ 软复位、表外寄存器、ProjID 与 FwVersion（没给值）、初始化没完就访问。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, int, noArgs, observe } from '../define.mjs';

const REG = { gesture: 0x01, chipId: 0xa7, projectId: 0xa8, firmware: 0xa9, motionMask: 0xec, pulseWidth: 0xed, scanPeriod: 0xee, irqCtl: 0xfa, ioCtl: 0xfd };
const GESTURES = { up: 0x01, down: 0x02, left: 0x03, right: 0x04, click: 0x05, 'double-click': 0x0b, 'long-press': 0x0c };
const IRQ = { test: 0x80, touch: 0x40, change: 0x20, motion: 0x10 };
const EN_DOUBLE_CLICK = 0x01;
const SOFT_RESET = 0x04;
const PULSE_UNIT_US = 100;
const SCAN_UNIT_US = 10_000;
const INIT_US = 100_000;

const within = (min, max) => (v) => v >= min && v <= max;
const anyByte = () => true;
/* 可写寄存器：[地址, 初值（手册没给的为 0）, 合法值]；IrqCtl 没写过时为 null */
const WRITABLE = [
  [REG.motionMask, 0, within(0, 7)], [REG.pulseWidth, 10, within(1, 200)], [REG.scanPeriod, 1, within(1, 30)], [0xef, 0, anyByte],
  [0xf4, 5, within(1, 5)], [0xf5, 48, within(1, 255)], [0xf6, 3, within(0, 3)], [0xf7, 7, within(1, 255)], [0xf8, 0, within(1, 255)],
  [0xf9, 2, anyByte], [REG.irqCtl, null, (v) => !(v & IRQ.test)], [0xfb, 0, anyByte], [0xfc, 10, anyByte], [REG.ioCtl, 0, (v) => !(v & SOFT_RESET)], [0xfe, 0, anyByte],
];
const LEGAL = new Map(WRITABLE.map(([reg, , check]) => [reg, check]));

function touchProblem(args, { width, height }) {
  const inside = (name, size) => (Number.isInteger(args[name]) && args[name] >= 0 && args[name] < size ? null : `"${name}" must be an integer 0..${size - 1}, got ${JSON.stringify(args[name])}`);
  if (args.gesture !== undefined && !Object.hasOwn(GESTURES, args.gesture)) return `"gesture" must be ${Object.keys(GESTURES).join(' | ')}, got ${JSON.stringify(args.gesture)}`;
  return inside('x', width) ?? inside('y', height);
}

export const cst816d = {
  type: 'cst816d', chips: ['CST816D', 'CST816S'], needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int', 'rst'], actions: ['touch', 'release'],
  validate: { touch: touchProblem, release: noArgs },
  params: {
    address: address(0x15), width: int(1, 4095, 240), height: int(1, 4095, 240),
    chipId: { ...int(0, 255, 0xb6), hint: 'integer 0..255; the published documents give no value' },
    intPulseUs: { ...int(100, 20_000, 1000), check: (v) => v >= 100 && v <= 20_000 && v % PULSE_UNIT_US === 0, hint: '100..20000 in steps of 100 (IrqPulseWidth 1..200 x 0.1 ms)' },
  },
  observations: observe({ boolean: 'pressed intAsserted', number: 'x y gestureId touchCount touches reads unmodeled' }),
  create(io) {
    const { chipId, intPulseUs } = io.params;
    let pressed = false; let x = 0; let y = 0; let gestureId = 0; let touches = 0; let reads = 0; let unmodeled = 0;
    let settings; let readyAt = 0; let asserted = false; let cancelPulse = null; let cancelScan = null;
    let pointer = 0; let first = false;

    const note = (reason, data) => { unmodeled++; io.emit('unmodeled', { reason, ...data }); };
    const inReset = () => io.has('rst') && io.level('rst') === 0;
    const setInt = (low) => { asserted = low; if (io.has('int')) io.drive('int', low ? 0 : null); io.mark(); };
    const stop = () => { cancelPulse?.(); cancelScan?.(); cancelPulse = null; cancelScan = null; setInt(false); };
    const boot = () => {
      stop();
      settings = new Map(WRITABLE.map(([reg, initial]) => [reg, initial]));
      settings.set(REG.pulseWidth, intPulseUs / PULSE_UNIT_US);
      pressed = false; gestureId = 0; x = 0; y = 0;
      readyAt = io.nowUs() + INIT_US;
    };
    const pulse = () => {
      cancelPulse?.(); setInt(true);
      cancelPulse = io.after(settings.get(REG.pulseWidth) * PULSE_UNIT_US, () => { cancelPulse = null; setInt(false); });
    };
    const enabled = (bit) => (settings.get(REG.irqCtl) & bit) !== 0;
    /* EnTouch：按住期间每个扫描周期报一次 */
    const scan = () => {
      if (!pressed || !enabled(IRQ.touch)) { cancelScan = null; return; }
      pulse();
      cancelScan = io.after(settings.get(REG.scanPeriod) * SCAN_UNIT_US, scan);
    };
    const report = (hasGesture) => {
      if (settings.get(REG.irqCtl) === null || enabled(IRQ.change) || (hasGesture && enabled(IRQ.motion))) pulse();
      if (!cancelScan) scan();
      io.mark();
    };
    const readable = (reg) => {
      const frame = [gestureId, pressed ? 1 : 0, x >> 8, x & 0xff, y >> 8, y & 0xff];
      if (reg >= REG.gesture && reg < REG.gesture + frame.length) return frame[reg - REG.gesture];
      if (reg === REG.chipId) return chipId;
      if (settings.has(reg)) return settings.get(reg) ?? 0;
      note('register without a published value; reads 0', { register: reg });
      return 0;
    };
    const write = (reg, value) => {
      if (LEGAL.get(reg)?.(value)) settings.set(reg, value);
      else note('register or value without a published, modeled effect', { register: reg, value });
    };
    io.i2c(io.params.address, {
      accept: () => !inReset(),
      begin(writing) {
        first = writing;
        if (!writing) reads++;
        const left = readyAt - io.nowUs();
        if (left > 0) { note('accessed before the documented initialization time elapsed', { atUs: INIT_US - left, maxUs: INIT_US }); readyAt = 0; }
      },
      write(byte) { if (first) { pointer = byte; first = false; } else { write(pointer, byte); pointer = (pointer + 1) & 0xff; } return true; },
      read() { const value = readable(pointer); pointer = (pointer + 1) & 0xff; return value; },
    });
    if (io.has('int')) io.wirePull('int', 1);
    /* 低电平复位；从低回高才重新计初始化时间，悬空变高不算复位 */
    let held = false;
    if (io.has('rst')) io.onPin('rst', (level) => { if (level === 0 || held) boot(); held = level === 0; });
    boot();
    return {
      state: () => ({ pressed, intAsserted: asserted, x, y, gestureId, touchCount: pressed ? 1 : 0, touches, reads, unmodeled }),
      power(on) { if (io.has('int')) io.wirePull('int', on ? 1 : null); if (on) boot(); else stop(); },
      actions: {
        touch(args) {
          if (inReset()) return;
          ({ x, y } = args);
          if (!pressed) touches++;
          pressed = true;
          const code = GESTURES[args.gesture] ?? 0;
          gestureId = code === GESTURES['double-click'] && !(settings.get(REG.motionMask) & EN_DOUBLE_CLICK) ? 0 : code;
          report(gestureId !== 0);
        },
        release() { if (!pressed) return; pressed = false; report(false); },
      },
    };
  },
};
