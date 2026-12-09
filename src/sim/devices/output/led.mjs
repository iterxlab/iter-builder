/**
 * [INPUT]: 依赖 ../../world/frame 的 EdgeMeter 与 ../../world/duration 的 DurationMeter、共用时长属性描述。
 * [OUTPUT]: 对外提供 led、servo 设备定义。
 * [POS]: sim/devices/output 的引脚量输出；只从边沿计量得出物理量：LED 的亮灭/时长/占空比/频率（只有供电且引脚处在导通电平才亮，浮空不亮），舵机的脉宽/角度（依据舵机通用 50Hz 脉宽约定，范围数据化）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ACTIVE_TIME_OBSERVATIONS, DurationMeter } from '../../world/duration.mjs';
import { EdgeMeter } from '../../world/frame.mjs';
import { flag, num, observe } from '../define.mjs';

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

export const servo = {
  type: 'servo', needs: ['pulses'], pins: ['signal'],
  observations: [
    ...observe({ boolean: 'attached', number: 'angle' }, { angle: '°' }),
    ...['pulseUs', 'periodUs'].map((path) => ({ path, type: 'number', unit: 'µs', requiresControlledClock: true })),
  ],
  params: { minUs: num(100, 5000, 544), maxUs: num(100, 5000, 2400), range: num(1, 720, 180) },
  create(io) {
    const { minUs, maxUs, range } = io.params;
    const meter = new EdgeMeter(); let hasPublished = false; let pubAttached = false; let pubAngleKey = 0;
    const angleOf = (pulse) => +(Math.min(1, Math.max(0, (pulse - minUs) / (maxUs - minUs))) * range).toFixed(1);
    io.onPin('signal', (level, us) => { meter.edge(level, us); if (level !== 1) io.mark(); });
    const state = () => {
      const attached = meter.active(io.nowUs()) && meter.highUs !== null;
      return { attached, pulseUs: attached ? +meter.highUs.toFixed(1) : null, periodUs: attached ? +meter.periodUs.toFixed(1) : null, angle: attached ? angleOf(meter.highUs) : null };
    };
    return {
      state,
      publish() {
        const attached = meter.active(io.nowUs()) && meter.highUs !== null;
        /* 脉冲序列停下（detach）不会再有下降沿：序列还在就继续回看，停下后发出 attached:false */
        if (attached) io.mark();
        const angle = attached ? angleOf(meter.highUs) : null;
        const angleKey = Math.round(angle ?? -1);
        if (hasPublished && attached === pubAttached && angleKey === pubAngleKey) return null;
        hasPublished = true; pubAttached = attached; pubAngleKey = angleKey;
        return {
          kind: 'position',
          data: { attached, pulseUs: attached ? +meter.highUs.toFixed(1) : null, periodUs: attached ? +meter.periodUs.toFixed(1) : null, angle },
        };
      },
      power: (on) => { if (!on) meter.reset(); },
    };
  },
};
