/**
 * [INPUT]: 依赖 ../define 的 int、num、oneOf。
 * [OUTPUT]: 对外提供 vl6180x（ToF 测距 + 环境光传感器）设备定义。
 * [POS]: sim/devices/input 的 I2C 测量型传感器；依据 ST VL6180X 公开数据手册 DocID026171 Rev 7 与应用笔记 AN4545（DocID026571 Rev 1）实现：
 *        地址 0x29，16 位寄存器索引 MSB 先、读写自动递增，多字节寄存器 MSB 在低地址；复位值取第 6 章，SYSTEM__FRESH_OUT_OF_RESET 读 1，AN4545 第 9 节的私有寄存器只存不解释。
 *        GPIO0 是 CE（模块上拉）：拉低进硬件待机、不应答，拉高后 MCU 启动 1 ms（t4）再应答；上电视为已启动（真实 MCU 自身上电延时远长于 1 ms）。
 *        SYSRANGE__START / SYSALS__START 位 0 启停、位 1 选单次或连续，连续周期 (码+1)×10 ms，INTERLEAVED_MODE__ENABLE 让每次 ALS 后紧跟一次测距；新启动中止进行中的测量。
 *        测距耗时 = 3.2 ms 预校准 + 收敛时间（表 11，按距离与反射率插值）+ 读出平均（1.3 ms + 64.5 µs × 0x10A），超过最大收敛时间报 7；
 *        视场内无目标：ECE 开且阈值非零 0.5 ms 后报 6，否则跑满最大收敛时间报 7；结果 = 距离 + (0x24 偏移 − 出厂偏移)，越界按 AN4545 表 1 报 12/13 并钳在 0/255；
 *        上溢点取 8 位结果上限 255，不模拟手册“典型约 200 mm”的条件相关溢出。
 *        ALS 计数 = lux ÷ 0.32 × 增益 × 积分时间/100 ms × 定标器，耗时 1.1 × 积分时间，超 16 位报溢出；中断按 0x014 模式与阈值置 0x04F、0x015 清除，GPIO 开漏输出。
 *        串扰补偿、range ignore、SNR、DMAX 与环境光对测距的影响依赖模拟量，不建模。
 *        上电与每次启动都在 0x29；经 0x212 改址只改本器件的总线端点。多颗同址器件可同时接在一条总线上（用 GPIO0/CE 逐颗启动再改址），同时应答才是冲突，由 world/bus 在事务时刻判定并报告。
 *        set 与电路参数共用同一套校验，非法值保留原值并发 rejected 事件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, num, oneOf, inputs, observe } from '../define.mjs';

/* 复位值（第 6 章）；NVM 写入的日期/时间读 0，出厂偏移 0x024 取参数 */
const RESET = {
  0x000: 0xb4, 0x001: 0x01, 0x002: 0x03, 0x003: 0x01, 0x004: 0x02,
  0x010: 0x60, 0x011: 0x20, 0x016: 0x01, 0x019: 0xff, 0x01b: 0xff, 0x01c: 0x31, 0x021: 0x14, 0x02c: 0xa0, 0x02d: 0x11,
  0x03a: 0xff, 0x03b: 0xff, 0x03e: 0xff, 0x03f: 0x06, 0x04d: 0x01, 0x04e: 0x01, 0x10a: 0x30, 0x119: 0x01, 0x120: 0x01, 0x212: 0x29,
};
const RESULTS = { first: 0x04d, last: 0x083 };
/* SYSTEM__GROUPED_PARAMETER_HOLD 置 1 时，这些寄存器在下次测量开始时不被固件拷贝 */
const HELD = [0x014, 0x019, 0x01a, 0x03a, 0x03b, 0x03c, 0x03d, 0x03f, 0x040, 0x041];
const HISTORY = { first: 0x052, bytes: 16 };

const BOOT_US = 1000;
const PRECAL_US = 3200;
const ECE_US = 500;
const VHV_US = 200;
const CONVERGED_COUNT = 15360;
/* 表 11：10..100 mm 每 10 mm 的典型收敛时间（ms），表外取端点 */
const CONVERGENCE_MS = {
  3: [0.43, 0.94, 1.89, 3.07, 4.35, 5.70, 7.07, 8.41, 9.58, 10.73],
  5: [0.33, 0.73, 1.40, 2.25, 3.24, 4.22, 5.35, 6.45, 7.56, 8.65],
  17: [0.18, 0.28, 0.51, 0.81, 1.18, 1.60, 2.07, 2.58, 3.14, 3.69],
  88: [0.18, 0.18, 0.18, 0.18, 0.24, 0.32, 0.49, 0.50, 0.61, 0.73],
};
const ERROR = { none: 0, ece: 6, maxConvergence: 7, underflow: 12, overflow: 13 };
/* 0x03F 低 3 位 → 增益：nominal 为寄存器说明的设计值，characterized 为表 17 的实测典型值 */
const ALS_GAINS = {
  nominal: [20, 10, 5, 2.5, 1.67, 1.25, 1, 40],
  characterized: [20, 10.32, 5.21, 2.6, 1.72, 1.28, 1.01, 40],
};
const LUX_PER_COUNT = 0.32;
const ALS_OVERFLOW = 1;
/* 中断模式（0x014）与状态（0x04F）同编码：1 低于低阈值、2 高于高阈值、3 窗外、4 新样本 */
const INTERRUPT_HIT = { 1: (v, lo) => v < lo, 2: (v, lo, hi) => v > hi, 3: (v, lo, hi) => v < lo || v > hi, 4: () => true };
/* GPIO 都是开漏；GPIO0 复位时是 CE 输入（0x010 位 6），硬件待机时 GPIO1 输出低 */
const GPIOS = [{ key: 'gpio0', reg: 0x010, ce: 0x40 }, { key: 'gpio1', reg: 0x011, standbyLow: true }];
const INTERRUPT_OUTPUT = 0b1000;

/* 目标距离：null = 视场内没有目标 */
const distance = (def) => ({
  ...num(0, 10_000, def),
  parse: (v) => (v === null ? null : Number(v)),
  check: (v) => v === null || (Number.isFinite(v) && v >= 0 && v <= 10_000),
  hint: 'mm 0..10000, or null for no target',
});

/* 可由 set 改的物理量：电路参数与 set 共用同一份规格 */
const SCENE = { mm: distance(100), lux: num(0, 200_000, 100) };

function convergenceUs(mm, reflectance) {
  const row = CONVERGENCE_MS[reflectance];
  const x = (Math.min(100, Math.max(10, mm)) - 10) / 10;
  const i = Math.min(row.length - 2, Math.floor(x));
  return Math.round((row[i] + (row[i + 1] - row[i]) * (x - i)) * 1000);
}

export const vl6180x = {
  type: 'vl6180x', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['gpio0', 'gpio1'], actions: ['set'],
  observations: observe({ number: 'mm lux address freshOutOfReset interrupt range.value range.error range.ranges als.count als.error als.gain als.integrationMs als.reads', string: 'phase reflectance', object: 'range als', boolean: 'range.continuous als.continuous' }, { mm: 'mm', lux: 'lx', reflectance: '%', 'range.value': 'mm', 'als.count': 'counts', 'als.integrationMs': 'ms' }),
  setParams: inputs(SCENE, { mm: ['mm', 'Distance to the target; null means no target.', { nullable: true }], lux: ['lx', 'Ambient illuminance.'] }),
  params: {
    ...SCENE, reflectance: oneOf(['3', '5', '17', '88'], '17'),
    offset: int(-128, 127, 0), gains: oneOf(['nominal', 'characterized'], 'nominal'),
  },
  create(io) {
    const { reflectance, offset: factoryOffset } = io.params;
    const gains = ALS_GAINS[io.params.gains];
    const scene = { mm: io.params.mm, lux: io.params.lux };
    const regs = new Map(); const held = new Map(); const timers = new Set();
    const loops = { range: null, als: null };
    let phase = 'ready'; let current = RESET[0x212];
    let index = 0; let got = 0; let inflight = null; let ranges = 0; let alsReads = 0;

    const get = (a) => regs.get(a) ?? 0;
    const word = (a, from = get) => (from(a) << 8) | from(a + 1);
    const put = (a, value, bytes) => { for (let i = 0; i < bytes; i++) regs.set(a + i, (value >>> (8 * (bytes - 1 - i))) & 0xff); };
    const cfg = (a) => held.get(a) ?? get(a);
    const signed8 = (v) => (v & 0x80 ? v - 0x100 : v);

    const later = (us, fn) => {
      const stop = () => { cancel(); timers.delete(stop); };
      const cancel = io.after(us, () => { timers.delete(stop); fn(); });
      timers.add(stop);
      return stop;
    };
    const cancelAll = () => { for (const stop of [...timers]) stop(); inflight = null; loops.range = null; loops.als = null; };

    const resetRegisters = () => {
      regs.clear(); held.clear();
      for (const [a, v] of Object.entries(RESET)) regs.set(Number(a), v);
      regs.set(0x024, factoryOffset & 0xff);
      for (const a of HELD) held.set(a, get(a));
      setAddress(RESET[0x212]);
    };
    /* 地址是器件自己的寄存器（0x212）：改址只改自己在总线上的端点，同址器件是否冲突由总线在事务时刻判定（world/bus） */
    const setAddress = (next) => { current = next; retarget(next); };

    /* 开漏：拉低 = 驱动 0，释放 = 交给上拉 */
    const wiredGpios = GPIOS.filter((g) => io.has(g.key));
    const updateGpio = () => {
      for (let i = 0; i < wiredGpios.length; i++) {
        const g = wiredGpios[i];
        const config = get(g.reg);
        if (phase === 'standby' || phase === 'boot') { if (!g.ce) io.drive(g.key, phase === 'standby' && g.standbyLow ? 0 : null); continue; }
        if ((g.ce && (config & g.ce)) || ((config >> 1) & 0x0f) !== INTERRUPT_OUTPUT) { io.drive(g.key, null); continue; }
        const asserted = get(0x04f) !== 0; const activeHigh = Boolean(config & 0x20);
        io.drive(g.key, asserted === activeHigh ? null : 0);
      }
    };

    const setReady = (ready) => { regs.set(0x04d, (get(0x04d) & 0xf0) | ready); regs.set(0x04e, (get(0x04e) & 0xf0) | ready); };
    const latch = () => { if (!(get(0x017) & 1)) for (const a of HELD) held.set(a, get(a)); };
    const raise = (shift, mode, value, low, high) => {
      if (!INTERRUPT_HIT[mode]?.(value, low, high)) return;
      regs.set(0x04f, (get(0x04f) & ~(0x07 << shift)) | (mode << shift));
      updateGpio();
    };
    /* 历史缓冲：最新值在 0x052，测距 16 个字节、ALS 8 个字 */
    const remember = (alsMode, bytes) => {
      const ctrl = get(0x012);
      if (!(ctrl & 1) || Boolean(ctrl & 2) !== alsMode) return;
      const { first, bytes: size } = HISTORY;
      for (let i = size - 1; i >= bytes.length; i--) regs.set(first + i, get(first + i - bytes.length));
      bytes.forEach((b, i) => regs.set(first + i, b));
    };

    const planRange = () => {
      const maxUs = (get(0x01c) & 0x3f) * 1000;
      const averagingUs = 1300 + 64.5 * get(0x10a);
      const failed = (error, convUs) => ({ us: PRECAL_US + convUs, error, value: 255, convUs, count: 0 });
      const { mm } = scene;
      if (mm === null) return (get(0x02d) & 1) && word(0x022) ? failed(ERROR.ece, ECE_US) : failed(ERROR.maxConvergence, maxUs);
      const convUs = convergenceUs(mm, reflectance);
      if (convUs + averagingUs > maxUs) return failed(ERROR.maxConvergence, maxUs);
      const value = Math.round(mm + signed8(get(0x024)) - factoryOffset);
      const error = value < 0 ? ERROR.underflow : value > 255 ? ERROR.overflow : ERROR.none;
      return { us: PRECAL_US + convUs + averagingUs, error, value: Math.min(255, Math.max(0, value)), convUs, count: CONVERGED_COUNT };
    };
    const finishRange = (p) => {
      regs.set(0x062, p.value); regs.set(0x064, p.value);
      regs.set(0x04d, (p.error << 4) | (get(0x04d) & 0x0f));
      put(0x066, p.count ? Math.min(0xffff, Math.round((p.count / p.convUs) * 128)) : 0, 2);
      put(0x06c, p.count, 4); put(0x07c, p.convUs, 4); put(0x080, p.convUs, 4);
      remember(false, [p.value]);
      raise(0, cfg(0x014) & 0x07, p.value, cfg(0x01a), cfg(0x019));
      ranges++;
      io.emit('range', { mm: scene.mm, value: p.value, error: p.error, ranges });
    };

    const planAls = () => {
      const integrationMs = (word(0x040, cfg) & 0x1ff) + 1;
      const gain = gains[cfg(0x03f) & 0x07];
      const scaler = (get(0x120) & 0x0f) || 1;
      const count = Math.round(((scene.lux / LUX_PER_COUNT) * gain * integrationMs) / 100) * scaler;
      return { us: Math.round(1100 * integrationMs), count: Math.min(0xffff, count), error: count > 0xffff ? ALS_OVERFLOW : 0, gain, integrationMs };
    };
    const finishAls = (p) => {
      put(0x050, p.count, 2);
      regs.set(0x04e, (p.error << 4) | (get(0x04e) & 0x0f));
      remember(true, [p.count >> 8, p.count & 0xff]);
      raise(3, (cfg(0x014) >> 3) & 0x07, p.count, word(0x03c, cfg), word(0x03a, cfg));
      alsReads++;
      io.emit('als', { lux: scene.lux, count: p.count, gain: p.gain, integrationMs: p.integrationMs, error: p.error, reads: alsReads });
    };
    const KINDS = { range: { plan: planRange, finish: finishRange, period: 0x01b }, als: { plan: planAls, finish: finishAls, period: 0x03e } };

    /* 单次与连续共用：新启动中止进行中的测量；交错模式下 ALS 完成后紧跟一次测距 */
    const measure = (kind, then) => {
      inflight?.stop();
      if (get(0x012) & 0x04) { for (let i = 0; i < HISTORY.bytes; i++) regs.set(HISTORY.first + i, 0); regs.set(0x012, get(0x012) & ~0x04); }
      latch();
      const p = KINDS[kind].plan();
      setReady(0);
      inflight = { kind, stop: later(p.us, () => { inflight = null; setReady(1); KINDS[kind].finish(p); if (then) measure(then); }) };
    };
    const loop = (kind) => {
      loops[kind] = later((get(KINDS[kind].period) + 1) * 10_000, () => loop(kind));
      if (inflight) return;
      measure(kind, kind === 'als' && get(0x2a3) === 1 ? 'range' : null);
    };
    const command = (kind, value) => {
      if (!(value & 1)) return;
      if (loops[kind]) { loops[kind](); loops[kind] = null; return; }
      if (value & 2) loop(kind); else measure(kind);
    };
    const readdress = (value) => setAddress(value & 0x7f);
    const EFFECTS = {
      0x010: updateGpio, 0x011: updateGpio,
      0x015: (v) => { regs.set(0x04f, get(0x04f) & ~((v & 1 ? 0x07 : 0) | (v & 2 ? 0x38 : 0) | (v & 4 ? 0xc0 : 0))); updateGpio(); },
      0x018: (v) => { regs.set(0x018, v & 0x02); command('range', v); },
      0x038: (v) => { regs.set(0x038, v & 0x02); command('als', v); },
      0x02e: (v) => { if (v & 1) later(VHV_US, () => regs.set(0x02e, get(0x02e) & ~0x01)); },
      0x212: readdress,
    };
    const writeRegister = (a, v) => {
      if (a >= RESULTS.first && a <= RESULTS.last) return;
      regs.set(a, v);
      EFFECTS[a]?.(v);
    };

    const device = {
      begin: (write) => { if (write) got = 0; },
      write(byte) {
        if (got < 2) { index = got ? ((index << 8) | byte) & 0xffff : byte; got++; return true; }
        writeRegister(index, byte); index = (index + 1) & 0xffff;
        return true;
      },
      read() { const v = get(index); index = (index + 1) & 0xffff; return v; },
    };
    const retarget = io.i2c(current, { ...device, accept: () => phase === 'ready' });

    const standby = () => { cancelAll(); phase = 'standby'; updateGpio(); };
    const boot = (us) => {
      cancelAll(); resetRegisters(); phase = 'boot'; updateGpio();
      if (us) later(us, () => { phase = 'ready'; updateGpio(); }); else { phase = 'ready'; updateGpio(); }
    };
    const ceLow = () => io.has('gpio0') && io.level('gpio0') === 0;
    if (io.has('gpio0')) {
      io.wirePull('gpio0', 1);
      io.onPin('gpio0', (level) => {
        if (phase !== 'standby' && !(get(0x010) & GPIOS[0].ce)) return;
        if (level === 0 && phase !== 'standby') standby();
        else if (level === 1 && phase === 'standby') boot(BOOT_US);
      });
    }
    if (io.has('gpio1')) io.wirePull('gpio1', 1);
    resetRegisters();
    if (ceLow()) standby(); else boot(0);

    return {
      state: () => ({
        mm: scene.mm, lux: scene.lux, reflectance, phase, address: current, freshOutOfReset: get(0x016) & 1, interrupt: get(0x04f),
        range: { value: get(0x062), error: get(0x04d) >> 4, continuous: Boolean(loops.range), ranges },
        als: { count: word(0x050), error: get(0x04e) >> 4, gain: gains[get(0x03f) & 0x07], integrationMs: (word(0x040) & 0x1ff) + 1, continuous: Boolean(loops.als), reads: alsReads },
      }),
      power: (on) => {
        if (!on) { cancelAll(); phase = 'off'; return; }
        if (ceLow()) { resetRegisters(); standby(); } else boot(0);
      },
      actions: {
        set: (a) => {
          for (const [key, spec] of Object.entries(SCENE)) {
            if (a[key] === undefined) continue;
            const value = spec.parse(a[key]);
            if (spec.check(value)) scene[key] = value; else io.emit('rejected', { [key]: a[key], expected: spec.hint });
          }
        },
      },
    };
  },
};
