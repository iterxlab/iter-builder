/**
 * [INPUT]: 依赖 ../define 的 num、oneOf、inputs、observe、publishes、publisher，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 tcs3200（颜色光频转换器，TCS3200/TCS3210/TCS230）设备定义。
 * [POS]: sim/devices/input 的光频输出传感器；依据 ams TCS3200, TCS3210 数据手册（v1-00 2016-07-13、TCS3200 v1-01 2018-03-14）与 TAOS TCS230 数据手册（TAOS046Q 2008-07）实现：
 *        S0/S1 选输出比例 LL 掉电、LH 2%、HL 20%、HH 100%；S2/S3 选光电二极管 LL 红、LH 蓝、HL 透明、HH 绿；OE 高电平使 OUT 高阻（100 ns）。
 *        OUT 是 50% 占空比方波，频率 = 比例 × min(满量程 600 kHz, 暗频 2 Hz + Re × Ee)；Ee 是所选那组光电二极管的等效辐照度（µW/cm²，按透明通道 470 nm 典型响应度 Re 折算），set 改四组辐照度，取值与参数同一规格，非法值按用法错误失败。
 *        S0–S3、OE 任一跳变：比例计数器清零，输出保持当前电平，1 µs 后拉高开始新的有效周期（手册：响应时间 = 新频率一个周期 + 1 µs）；掉电恢复 100 µs。
 *        辐照度阶跃不清计数器（手册只对选择线跳变清零）：当前半周期已走过的比例保留，剩余部分按新频率走完，之后整段用新半周期，不产生被截短的脉冲，下一个边沿最迟在一个新半周期内到来。
 *        掉电时 TCS3200/TCS3210 的 OUT 高阻，TCS230 保持低电平。没有驱动的选择线按低电平算，OE 不接按接地（手册推荐接法）。VDD 上电沿用掉电恢复的 100 µs（手册未给上电时间，属取舍）。
 *        OUT 只在本器件的驱动真的变化时才写：多片共用 OUT 时，停用的那片不会在选择线跳变时反复释放而覆盖正在输出的那片。
 *        波形按 t0 + k × 半周期 的绝对时刻排边沿，不随引擎步长漂移；没有精确边沿的引擎接不了（needs edges）。
 *        固件侧读数（UNO 标定，test/sim/published.firmware.test.mjs）：AVR 核心 pulseIn 按循环次数计时，关中断时读数等于半周期（−1..+2 µs）；
 *        开着中断时 Timer0 溢出中断（每 1024 µs）等 ISR 占用的周期不计入，读数只会偏短（每次溢出约 6 µs），这是核心代码的行为，真片同样如此，不是模型频率误差。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { num, oneOf, inputs, observe, publishes, publisher } from '../define.mjs';

/* 型号差异是数据：透明通道 470 nm 典型响应度（Hz per µW/cm²，100% 比例）与掉电时的 OUT 电平（null = 高阻） */
const MODELS = {
  tcs3200: { responsivity: 331, downLevel: null },
  tcs3210: { responsivity: 124, downLevel: null },
  tcs230: { responsivity: 424, downLevel: 0 },
};
const FULL_SCALE_HZ = 600_000;
const DARK_HZ = 2;
/* 选择线电平 → 选项；下标为 (highBit << 1) | lowBit */
const SCALING_BY_BITS = [0, 0.02, 0.2, 1];
const PHOTODIODE_BY_BITS = ['red', 'blue', 'clear', 'green'];
const CHANNELS = ['red', 'green', 'blue', 'clear'];
const SELECT_PINS = ['s0', 's1', 's2', 's3', 'oe'];
const RESTART_US = 1;
const WAKE_US = 100;
const OE_US = 0.1;

/* output 事件带的输出：固件经 S0–S3、OE 选出的结果，宿主据此公布可断言的输出 */
const OUTPUTS = publishes('output', {
  photodiode: ['string', 'Photodiode group selected by S2/S3: red / blue / clear / green.'],
  scalingPct: ['number', 'Output frequency scaling selected by S0/S1: 0 (power down), 2, 20 or 100.', '%'],
  enabled: ['boolean', 'OUT is enabled (OE low or not wired); false while OE is high and OUT is high impedance.'],
  hz: ['number', 'Frequency of the square wave on OUT; 0 while powered down, disabled or restarting after a select line change.', 'Hz'],
});

const LIGHT = Object.fromEntries(CHANNELS.map((channel) => [channel, num(0, 1e5, channel === 'clear' ? 300 : 100)]));

export const tcs3200 = {
  type: 'tcs3200', needs: ['gpio-out', 'gpio-in', 'edges'], pins: ['out', 's0', 's1', 's2', 's3'], optionalPins: ['oe'], actions: ['set'],
  observations: [...observe({number: 'red green blue clear edges', boolean: 'poweredDown'}, {red: 'µW/cm²', green: 'µW/cm²', blue: 'µW/cm²', clear: 'µW/cm²'}), ...OUTPUTS],
  setParams: inputs(LIGHT, Object.fromEntries(CHANNELS.map((channel) => [channel, ['µW/cm²', `Equivalent irradiance of the ${channel} photodiodes.`]]))),
  params: {
    model: oneOf(Object.keys(MODELS), 'tcs3200'),
    ...LIGHT,
  },
  create(io) {
    const chip = MODELS[io.params.model];
    const light = Object.fromEntries(CHANNELS.map((c) => [c, io.params[c]]));
    let asleep = true; let wokeAt = 0; let started = false;
    let hz = 0; let half = 0; let t0 = 0; let k = 0; let level = 1; let edges = 0; let timer = null;
    let driven; /* 本器件此刻对 OUT 的驱动：0/1/null（高阻），undefined = 还没驱动过 */

    const hasS0 = io.has('s0'); const hasS1 = io.has('s1');
    const hasS2 = io.has('s2'); const hasS3 = io.has('s3'); const hasOe = io.has('oe');
    const getScaling = () => SCALING_BY_BITS[((hasS0 && io.level('s0') === 1) ? 2 : 0) | ((hasS1 && io.level('s1') === 1) ? 1 : 0)];
    const getPhotodiode = () => PHOTODIODE_BY_BITS[((hasS2 && io.level('s2') === 1) ? 2 : 0) | ((hasS3 && io.level('s3') === 1) ? 1 : 0)];
    const isEnabled = () => !(hasOe && io.level('oe') === 1);
    const frequency = (scaling, photodiode) => scaling * Math.min(FULL_SCALE_HZ, DARK_HZ + chip.responsivity * light[photodiode]);
    const out = (v) => { if (v !== driven) { driven = v; io.drive('out', v); } };
    const clear = () => { timer?.(); timer = null; };
    const cancel = () => { clear(); started = false; };

    /* 边沿排在绝对时刻上：第 k 个边沿在 t0 + k × 半周期 */
    const toggle = () => {
      k++; edges++; level ^= 1;
      out(level);
      timer = io.after(Math.max(0, t0 + (k + 1) * half - io.nowUs()), toggle);
    };
    const begin = () => {
      hz = frequency(getScaling(), getPhotodiode()); half = 500_000 / hz; t0 = io.nowUs(); k = 0; level = 1; started = true;
      out(1);
      timer = io.after(half, toggle);
      io.mark();
    };
    /* 辐照度阶跃：计数器不清零，已走过的半周期比例保留，剩余部分按新半周期走完；网格在下一个边沿处重新锚定 */
    const retime = (next) => {
      const now = io.nowUs();
      const done = Math.min(1, Math.max(0, (now - (t0 + k * half)) / half));
      hz = next; half = 500_000 / next;
      const due = now + (1 - done) * half;
      t0 = due - (k + 1) * half;
      clear();
      timer = io.after(due - now, toggle);
      io.mark();
    };
    const stop = (v, delayUs) => {
      cancel(); hz = 0;
      if (delayUs) timer = io.after(delayUs, () => { timer = null; out(v); }); else out(v);
      io.mark();
    };
    /* 任一选择线跳变：计数器清零，1 µs 后（刚从掉电醒来则 100 µs 后）开始新周期 */
    const reprogram = () => {
      const scaling = getScaling();
      if (scaling === 0) asleep = true; else if (asleep) { asleep = false; wokeAt = io.nowUs(); }
      if (!isEnabled()) return stop(null, OE_US);
      if (asleep) return stop(chip.downLevel, 0);
      cancel();
      timer = io.after(Math.max(RESTART_US, wokeAt + WAKE_US - io.nowUs()), begin);
    };
    const powerUp = () => { asleep = true; reprogram(); };

    /* set 与参数同一规格：先全部校验再生效，NaN 与负数进不了时间线 */
    const irradiance = (key, raw) => {
      const spec = tcs3200.params[key];
      const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (tcs3200): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };

    for (const key of SELECT_PINS) if (io.has(key)) io.onPin(key, reprogram);
    powerUp();

    const pubState = () => ({ photodiode: getPhotodiode(), scalingPct: getScaling() * 100, enabled: isEnabled(), hz: started ? +hz.toFixed(3) : 0 });
    const state = () => ({ ...light, ...pubState(), poweredDown: asleep, edges });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      /* 断电时世界层已释放 OUT */
      power: (on) => { cancel(); hz = 0; driven = null; if (on) powerUp(); },
      actions: {
        set: (a) => {
          const next = Object.fromEntries(CHANNELS.filter((c) => a[c] !== undefined).map((c) => [c, irradiance(c, a[c])]));
          Object.assign(light, next);
          const f = frequency(getScaling(), getPhotodiode());
          if (started && f !== hz) retime(f);
        },
      },
    };
  },
};
