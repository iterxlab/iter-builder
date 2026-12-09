/**
 * [INPUT]: 依赖 world/duration 的 DurationMeter 与 ACTIVE_TIME_OBSERVATIONS（输出有效段的计量），../define 的 chipsByParam/flag/num/oneOf/inputs/publishes/publisher。
 * [OUTPUT]: 对外提供三种数字输出传感器模块的设备定义（输出脚都叫 out，场景用 set 注入被测条件）：
 *           digitalSensor（digital-sensor：比较器/施密特/霍尔开关的阈值 DO，chip 决定输出级）、
 *           touchKey（touch-key：TTP223 电容触摸，AHLB/TOG 焊盘、响应时间、上电稳定时间与最长输出时间）、
 *           pir（pir：BISS0001 / AS312 热释电，保持时间、封锁时间、可重复/不可重复触发）。
 * [POS]: sim/devices/input 的 A 层数字输出模块。与 button 的区别是输出由模块电路驱动：只在有电时作用在引脚上，
 *        开漏/集电极开路输出的板载上拉接在模块电源上（没电就没有上拉），且触摸与热释电有芯片自己的时序。
 *        依据：TI SLCS005AH（LM393/LM2903）与 SLCS006Z（LM339/LM2901）集电极开路输出；Allegro A3141..A3144 集电极开路、B > BOP 时导通（输出低）；
 *        onsemi MC74HC14A 推挽 CMOS 施密特反相器；Tontek TTP223 Ver 1.0（2008-04-07）；BISS0001 数据手册（Tx = 24576·R10·C6，Ti = 24·R9·C7，A 脚选可重复触发）；
 *        Nanyang Senba AS312 SENSOR MANUAL（TOH = TOL = 2.3 s 典型、不可调，推挽 REL 输出）。
 *        模块级事实（有效电平、板载上拉、电位器调出的保持时间）是参数，芯片级事实（输出级、固定时序）是数据。
 *        不建模：比较器的模拟阈值（AO 另用 analog 设备）、PIR 上电预热（BISS0001 只写“内建上电禁止”、AS312 没有给出时长）、TTP223 自校准漂移。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ACTIVE_TIME_OBSERVATIONS, DurationMeter } from '../../world/duration.mjs';
import { chipsByParam, flag, inputs, num, oneOf, publisher, publishes } from '../define.mjs';

/* 输出级：openCollector = 只能拉低，高电平来自上拉（模块板载上拉接模块电源）；否则推挽 */
export const DIGITAL_SENSOR_CHIPS = {
  /* TI SLCS005AH：LM393 / LM2903 双比较器，集电极开路输出 */
  lm393: { chips: ['LM393', 'LM2903'], openCollector: true },
  /* TI SLCS006Z：LM339 / LM2901 四比较器，集电极开路输出（多路板每路一台设备） */
  lm339: { chips: ['LM339', 'LM2901'], openCollector: true },
  /* Allegro A3141/2/3/4：霍尔开关，集电极开路，B > BOP 输出导通（低），B < BRP 关断 */
  a3144: { chips: ['A3141', 'A3142', 'A3143', 'A3144'], openCollector: true },
  /* onsemi MC74HC14A：推挽 CMOS 施密特反相器（循迹板用它整形光电管输出，每路一台设备） */
  '74hc14': { chips: ['74HC14', '74HCT14'], openCollector: false },
};

/* 输出级与有效段计量：on = 模块在报告“检测到”（输出处在有效电平）。没电时不驱动、上拉也随模块电源消失，on 为 false。 */
function outputStage(io, { openCollector, activeLevel, pullup }) {
  const active = activeLevel === 'high' ? 1 : 0;
  const meter = new DurationMeter();
  let on = false; let powered = true;
  const apply = (us) => {
    if (openCollector && pullup) io.wirePull('out', powered ? 1 : null);
    const level = on ? active : 1 - active;
    /* 集电极开路：晶体管导通才是低，高电平交给上拉（没有上拉就悬空） */
    io.drive('out', openCollector ? (level === 0 ? 0 : null) : level, us);
    meter.set(powered && on, us);
    io.mark();
  };
  return {
    meter,
    get on() { return on; },
    set(next, us = io.nowUs()) { if (next !== on) { on = next; apply(us); } },
    power(next, us = io.nowUs()) { powered = next; if (!next) on = false; apply(us); },
    start(initial = false) { on = initial; apply(io.nowUs()); },
  };
}

/* 输出有效段的计量与 switch-actuator / led 同一套名字（onCount、onMs、lastOnMs、intervals ……） */
const meterState = (io, stage) => stage.meter.state(io.nowUs(), io.timing);
const ACTIVE_OUTPUTS = {
  on: ['boolean', 'The module output is at its active level (it reports the condition).'],
  onCount: ['number', 'Times the output became active.'],
  lastOnMs: ['number', 'Length of the last completed active period.', 'ms'],
};
/* 发布事件只带上面三项（随状态变化），其余时长属性只在 state 里，随读取时刻求值 */
const activeObservations = (outputs) => [...outputs, ...ACTIVE_TIME_OBSERVATIONS.filter(({ path }) => !(path in ACTIVE_OUTPUTS))];

/* ---------------- digital-sensor：比较器 / 施密特 / 霍尔开关的 DO ---------------- */
const SENSOR_INPUTS = inputs({ detected: flag(false) }, {
  detected: [null, 'The condition the module is set to detect is present (obstacle, slot blocked, magnet, sound/light/flame/rain over the threshold ...).', { required: true }],
});
const SENSOR_OUTPUTS = publishes('digital-sensor', { detected: ['boolean', 'Condition injected by the scenario.'], ...ACTIVE_OUTPUTS });

export const digitalSensor = {
  type: 'digital-sensor', ...chipsByParam('chip', DIGITAL_SENSOR_CHIPS),
  needs: ['gpio-in'], pins: ['out'], actions: ['set'],
  params: {
    chip: oneOf(Object.keys(DIGITAL_SENSOR_CHIPS), 'lm393'),
    activeLevel: { ...oneOf(['low', 'high'], 'low'), hint: 'DO level while the condition is detected (typical LM393 modules: low)' },
    pullup: { ...flag(true), hint: 'the module has a pull-up resistor on DO (to the module supply); only matters for open-collector chips' },
    detected: flag(false),
  },
  setParams: SENSOR_INPUTS,
  observations: activeObservations(SENSOR_OUTPUTS),
  create(io) {
    const { openCollector } = DIGITAL_SENSOR_CHIPS[io.params.chip];
    const stage = outputStage(io, { openCollector, activeLevel: io.params.activeLevel, pullup: io.params.pullup });
    let detected = io.params.detected; let powered = true;
    const state = () => ({ detected, ...meterState(io, stage) });
    const pubState = () => ({ detected, on: stage.meter.on, onCount: stage.meter.count, lastOnMs: stage.meter.lastMs() });
    stage.start(detected);
    return {
      state,
      publish: publisher(SENSOR_OUTPUTS, pubState),
      power(on) { powered = on; stage.power(on); if (on) stage.set(detected); },
      actions: {
        set: ({ detected: next }) => { detected = Boolean(next); if (powered) stage.set(detected); io.mark(); },
      },
    };
  },
};

/* ---------------- touch-key：TTP223 ---------------- */
/* TTP223 Ver 1.0 p.1/p.3/p.5：输出响应时间最大值 60 ms（快速模式）、220 ms（低功耗模式，VDD=3V）；低功耗模式检测到触摸后转快速模式，
   松开约 12 s 后回到低功耗；上电约 0.5 s 稳定时间内功能禁止；MOTB=0 时最长输出约 100 s，超时回到上电初始状态、输出无效直到下一次检测。
   只给了上限的时间按上限取（与其余模型同一约定）。 */
const TTP223_FAST_MS = 60;
const TTP223_LOW_POWER_MS = 220;
const TTP223_FAST_HOLD_MS = 12_000;
const TTP223_STABLE_MS = 500;
const TTP223_MAX_ON_MS = 100_000;

const TOUCH_INPUTS = inputs({ touched: flag(false) }, {
  touched: [null, 'A finger is on the touch pad.', { required: true }],
});
const TOUCH_OUTPUTS = publishes('touch', { touched: ['boolean', 'Finger on the pad (scenario input).'], ...ACTIVE_OUTPUTS });

export const touchKey = {
  type: 'touch-key', chips: ['TTP223'], needs: ['gpio-in'], pins: ['out'], actions: ['set'],
  params: {
    /* TTP223 pad description：AHLB 1 = 低有效、0 = 高有效；TOG 1 = 翻转、0 = 直接。两脚片内下拉（I-PL），焊盘不短接即 0。
       常见 TTP223 模块的 A 焊盘接 AHLB、B 焊盘接 TOG */
    ahlb: { ...flag(false), hint: 'AHLB pad (module jumper A): true = output active low; false (open, internal pull-low) = active high' },
    tog: { ...flag(false), hint: 'TOG pad (module jumper B): true = toggle mode; false (open, internal pull-low) = direct (momentary) mode' },
    /* TTP223-BA6（SOT-23-6，常见模块所用）的 LPMB 在封装内固定接 VSS（低功耗模式）、MOTB 固定接 VDD（不限最长输出时间） */
    lowPower: { ...flag(true), hint: 'LPMB = VSS, low power mode (TTP223-BA6 fixes it); false = fast mode' },
    maxOn: { ...flag(false), hint: 'MOTB = VSS: limit the output to about 100 s (TTP223-BA6 fixes MOTB = VDD: unlimited)' },
    touched: flag(false),
  },
  setParams: TOUCH_INPUTS,
  observations: activeObservations(TOUCH_OUTPUTS),
  create(io) {
    const { tog, lowPower, maxOn } = io.params;
    const stage = outputStage(io, { openCollector: false, activeLevel: io.params.ahlb ? 'low' : 'high', pullup: false });
    let touched = io.params.touched;
    /* recognized：芯片判定为“在触摸”；suppressed：最长输出超时后把当前触摸当作基线，松开前不再检测 */
    let recognized = false; let suppressed = false; let ready = false; let powered = true;
    let fastUntilUs = -Infinity;
    let pending = null; let pendingTo = null; let stableTimer = null; let maxOnTimer = null;
    const cancel = (fn) => { fn?.(); return null; };
    const state = () => ({ touched, ...meterState(io, stage) });
    const pubState = () => ({ touched, on: stage.meter.on, onCount: stage.meter.count, lastOnMs: stage.meter.lastMs() });

    const recognize = (next) => {
      pending = null; pendingTo = null;
      recognized = next;
      if (next) {
        stage.set(tog ? !stage.on : true);
        if (maxOn) maxOnTimer = io.after(TTP223_MAX_ON_MS * 1000, timeout);
      } else {
        if (!tog) stage.set(false);
        maxOnTimer = cancel(maxOnTimer);
        fastUntilUs = io.nowUs() + TTP223_FAST_HOLD_MS * 1000;
      }
    };
    const timeout = () => {
      maxOnTimer = null; recognized = false; suppressed = true; fastUntilUs = -Infinity;
      stage.set(false);
    };
    const sense = () => {
      if (!powered || !ready) return;
      const want = touched && !suppressed;
      if (want === recognized) { pending = cancel(pending); pendingTo = null; return; }
      if (pendingTo === want) return;
      pending = cancel(pending);
      const slow = lowPower && !recognized && io.nowUs() >= fastUntilUs;
      pendingTo = want;
      pending = io.after((slow ? TTP223_LOW_POWER_MS : TTP223_FAST_MS) * 1000, () => recognize(want));
    };
    const powerUp = () => {
      ready = false; recognized = false; suppressed = false; fastUntilUs = -Infinity;
      stableTimer = io.after(TTP223_STABLE_MS * 1000, () => { stableTimer = null; ready = true; sense(); });
    };
    const powerDown = () => {
      pending = cancel(pending); pendingTo = null; stableTimer = cancel(stableTimer); maxOnTimer = cancel(maxOnTimer);
      ready = false; recognized = false;
    };
    stage.start();
    powerUp();
    return {
      state,
      publish: publisher(TOUCH_OUTPUTS, pubState),
      power(on) {
        powered = on;
        if (on) { stage.power(true); powerUp(); } else { powerDown(); stage.power(false); }
      },
      actions: {
        set: ({ touched: next }) => { touched = Boolean(next); if (!touched) suppressed = false; sense(); io.mark(); },
      },
    };
  },
};

/* ---------------- pir：BISS0001 / AS312 ---------------- */
const PIR_INPUTS = inputs({ motion: flag(false) }, {
  motion: [null, 'A warm body is moving in the detection zone (continuous motion keeps triggering).', { required: true }],
});
const PIR_OUTPUTS = publishes('pir', { motion: ['boolean', 'Motion in the zone (scenario input).'], ...ACTIVE_OUTPUTS });
const MAX_PIR_MS = 3_600_000;

export const pir = {
  type: 'pir', chips: ['BISS0001', 'AS312'], needs: ['gpio-in'], pins: ['out'], actions: ['set'],
  params: {
    /* 缺省是 AS312 的固定值（TOH、TOL 典型 2.3 s，不可调）；BISS0001 板按板上 R/C（或电位器）给出 Tx、Ti */
    holdMs: { ...num(0, MAX_PIR_MS, 2300), unit: 'ms', hint: 'output high time after the last trigger (BISS0001 Tx = 24576 x R10 x C6; AS312 TOH 2.3 s)' },
    blockMs: { ...num(0, MAX_PIR_MS, 2300), unit: 'ms', hint: 'trigger inhibit after the output falls (BISS0001 Ti = 24 x R9 x C7; AS312 TOL 2.3 s)' },
    retrigger: { ...flag(true), hint: 'BISS0001 A = 1 (retriggerable: each trigger restarts Tx); false = non-retriggerable (A = 0)' },
    motion: flag(false),
  },
  setParams: PIR_INPUTS,
  observations: activeObservations(PIR_OUTPUTS),
  create(io) {
    const { holdMs, blockMs, retrigger } = io.params;
    /* BISS0001 VO 与 AS312 REL 都是推挽、高有效 */
    const stage = outputStage(io, { openCollector: false, activeLevel: 'high', pullup: false });
    let motion = io.params.motion; let powered = true;
    let blockedUntilUs = -Infinity; let offTimer = null; let blockTimer = null;
    const cancel = (fn) => { fn?.(); return null; };
    const state = () => ({ motion, ...meterState(io, stage) });
    const pubState = () => ({ motion, on: stage.meter.on, onCount: stage.meter.count, lastOnMs: stage.meter.lastMs() });

    const armOff = () => { offTimer = cancel(offTimer); offTimer = io.after(holdMs * 1000, holdEnded); };
    /* 保持时间到：可重复触发且运动仍在 = 这段时间里一直有触发，保持继续；否则输出回低并进入封锁 */
    const holdEnded = () => {
      offTimer = null;
      if (retrigger && motion) { armOff(); return; }
      stage.set(false);
      blockedUntilUs = io.nowUs() + blockMs * 1000;
      blockTimer = io.after(blockMs * 1000, () => { blockTimer = null; if (motion) trigger(); });
    };
    const trigger = () => {
      if (stage.on) { if (retrigger) armOff(); return; }
      if (io.nowUs() < blockedUntilUs) return;
      stage.set(true);
      armOff();
    };
    const reset = () => { offTimer = cancel(offTimer); blockTimer = cancel(blockTimer); blockedUntilUs = -Infinity; };
    stage.start();
    if (motion) trigger();
    return {
      state,
      publish: publisher(PIR_OUTPUTS, pubState),
      power(on) {
        powered = on;
        reset();
        stage.power(on);
        if (on && motion) trigger();
      },
      actions: {
        set: ({ motion: next }) => {
          const was = motion;
          motion = Boolean(next);
          if (powered && motion && !was) trigger();
          /* 可重复触发：最后一次触发在运动结束的这一刻，Tx 从这里算起 */
          if (powered && !motion && was && retrigger && stage.on) armOff();
          io.mark();
        },
      },
    };
  },
};
