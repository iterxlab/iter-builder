/**
 * [INPUT]: 依赖 ../../world/frame 的 EdgeMeter 与 ../../world/duration 的 DurationMeter、共用时长属性描述。
 * [OUTPUT]: 对外提供 led、servo 设备定义。
 * [POS]: sim/devices/output 的引脚量输出；只从边沿计量得出物理量：LED 的亮灭/时长/占空比/频率（只有供电且引脚处在导通电平才亮，浮空不亮），舵机的脉宽/角度（依据舵机通用 50Hz 脉宽约定，范围数据化）。
 *        servo 的 mode: 'continuous' 是连续旋转舵机：依据 Feetech FS90R 产品规格书 V2.0 第 1 页 4-2（空载 110 RPM / 4.8 V、130 RPM / 6 V）与
 *        第 2 页 5-3（700～2300 µs）、5-4（停止 1500 ±45 µs）、5-6（死区宽度 90 µs）、5-7（1500→700 CW，1500→2300 CCW）；
 *        deadbandUs 是停止区的一半（±45），脉宽大于中位记 forward（FS90R 为 CCW）。停发脉冲后停转是模型约定，手册没写。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ACTIVE_TIME_OBSERVATIONS, DurationMeter } from '../../world/duration.mjs';
import { EdgeMeter } from '../../world/frame.mjs';
import { flag, num, observe, oneOf } from '../define.mjs';

export const led = {
  type: 'led', needs: ['gpio-out'], pins: ['pin'], params: { activeLow: flag(false) },
  observations: [
    ...observe({boolean: 'on', number: 'dutyPct frequencyHz transitions'}, {dutyPct: '%', frequencyHz: 'Hz'}),
    ...ACTIVE_TIME_OBSERVATIONS,
  ],
  create(io) {
    /* 导通电平：高有效的灯要引脚拉高（源电流），低有效的灯要引脚拉低（灌电流）；浮空（null）两头都不导通，不是“非高即低” */
    const conducting = io.params.activeLow ? 0 : 1;
    const lit = (level) => level === conducting;
    /* 计量的是“导通”这个量本身：亮起 = 上升沿，熄灭 = 下降沿，占空比就是导通时间占比。
     * 不能拿引脚高电平占比再按极性取反——那样低有效的灯会把浮空的时间也算成亮着 */
    const meter = new EdgeMeter(); const duration = new DurationMeter();
    let transitions = 0; let hasPublished = false; let pubOn = false; let pubDuty = 0; let pubFreq = 0;
    const change = (on, us) => { if (duration.set(on, us)) meter.edge(on ? 1 : 0, us); };
    change(lit(io.level('pin')), io.nowUs());
    io.onPin('pin', (level, us) => {
      transitions++;
      change(lit(level), us);
      io.mark();
    });
    const state = () => {
      const now = io.nowUs();
      return { ...duration.state(now, io.timing), dutyPct: meter.dutyPct(now), frequencyHz: meter.frequencyHz(now), transitions };
    };
    return {
      state,
      publish() {
        const now = io.nowUs();
        const on = duration.on;
        const dutyPct = meter.dutyPct(now);
        const frequencyHz = meter.frequencyHz(now);
        /* PWM 停下不会再有边沿：信号还在跑就继续按发布节奏回看，静止后发出最终的稳态 */
        if (meter.active(now)) io.mark();
        const dutyKey = Math.round(dutyPct ?? -1);
        const freqKey = Math.round(frequencyHz);
        if (hasPublished && on === pubOn && dutyKey === pubDuty && freqKey === pubFreq) return null;
        hasPublished = true; pubOn = on; pubDuty = dutyKey; pubFreq = freqKey;
        return { kind: 'light', data: { on, dutyPct, frequencyHz } };
      },
      power(on) {
        change(on && lit(io.level('pin')), io.nowUs());
        if (!on) meter.reset();
        io.mark();
      },
    };
  },
};

/* 连续旋转：转速 = 脉宽偏离中位的比例 × maxRpm，停止区内为 0；满速在 minUs / maxUs。
   停止区、满速脉宽与方向来自手册，两者之间按直线取值是近似（FS90R 手册没有给曲线）。
   圈数按最近一次脉冲的转速积分，脉冲序列停下（expiresUs）后不再转 */
function continuousRotation({ minUs, maxUs, neutralUs, deadbandUs, maxRpm }) {
  let rpm = 0; let revolutions = 0; let at = 0; let untilUs = 0;
  const speed = (pulse) => {
    const offset = pulse - neutralUs;
    if (Math.abs(offset) <= deadbandUs) return 0;
    const span = offset > 0 ? maxUs - neutralUs : neutralUs - minUs;
    return Math.max(-1, Math.min(1, offset / span)) * maxRpm;
  };
  const advance = (us) => {
    const end = Math.min(us, untilUs);
    if (end > at) revolutions += (rpm * (end - at)) / 60e6;
    at = us;
    if (us >= untilUs) rpm = 0;
  };
  return {
    follow(pulseUs, expiresUs, us) { advance(us); rpm = speed(pulseUs); untilUs = expiresUs; },
    stop(us) { advance(us); rpm = 0; untilUs = us; },
    state(us) { advance(us); return { rpm, revolutions, direction: rpm > 0 ? 'forward' : rpm < 0 ? 'reverse' : 'stopped' }; },
  };
}

const NO_ROTATION = { rpm: null, revolutions: null, direction: null };

export const servo = {
  type: 'servo', needs: ['pulses'], pins: ['signal'],
  observations: [
    ...observe({ boolean: 'attached', number: 'angle rpm revolutions', string: 'direction' }, { angle: '°', rpm: 'rpm', revolutions: 'rev' }),
    ...['pulseUs', 'periodUs'].map((path) => ({ path, type: 'number', unit: 'µs', requiresControlledClock: true })),
  ],
  params: {
    minUs: num(100, 5000, 544), maxUs: num(100, 5000, 2400), range: num(1, 720, 180),
    mode: oneOf(['position', 'continuous'], 'position'),
    neutralUs: num(500, 2500, 1500), deadbandUs: num(0, 500, 45), maxRpm: num(1, 1000, 110),
  },
  checkParams: ({ mode, minUs, maxUs, neutralUs, deadbandUs }) => (mode === 'continuous' && !(minUs < neutralUs - deadbandUs && neutralUs + deadbandUs < maxUs)
    ? `neutralUs ± deadbandUs (${neutralUs - deadbandUs}..${neutralUs + deadbandUs}) must lie inside minUs..maxUs (${minUs}..${maxUs})` : null),
  create(io) {
    const { minUs, maxUs, range, mode } = io.params;
    const meter = new EdgeMeter(); let published = null;
    const rotation = mode === 'continuous' ? continuousRotation(io.params) : null;
    const angleOf = (pulse) => +(Math.min(1, Math.max(0, (pulse - minUs) / (maxUs - minUs))) * range).toFixed(1);
    const running = (now) => meter.active(now) && meter.highUs !== null;
    io.onPin('signal', (level, us) => {
      meter.edge(level, us);
      if (level === 1) return;
      if (rotation && running(us)) rotation.follow(meter.highUs, meter.expiresUs, us);
      io.mark();
    });
    const position = () => {
      const attached = running(io.nowUs());
      return {
        attached, pulseUs: attached ? +meter.highUs.toFixed(1) : null, periodUs: attached ? +meter.periodUs.toFixed(1) : null,
        angle: attached && !rotation ? angleOf(meter.highUs) : null,
      };
    };
    return {
      state: () => ({ ...position(), ...(rotation ? rotation.state(io.nowUs()) : NO_ROTATION) }),
      publish() {
        const data = { ...position(), ...rotation?.state(io.nowUs()) };
        /* 脉冲序列停下（detach）不会再有下降沿：序列还在就继续回看，停下后发出 attached:false */
        if (data.attached) io.mark();
        const key = `${data.attached}|${Math.round(data.angle ?? -1)}|${Math.round(data.rpm ?? 0)}|${data.direction}`;
        if (key === published) return null;
        published = key;
        return { kind: 'position', data };
      },
      power(on) {
        if (on) return;
        rotation?.stop(io.nowUs());
        meter.reset();
      },
    };
  },
};
