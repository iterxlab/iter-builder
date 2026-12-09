/**
 * [INPUT]: 依赖 world/duration、world/port 的时钟精度与设备的 GPIO 电平和供电。
 * [OUTPUT]: switch-actuator 设备定义：有效电平、可选最短脉冲、工作次数和时长、状态变化事件。
 * [POS]: 只建模有源蜂鸣器、继电器、振动马达、MOS 开关负载、风扇的开关行为；浮空和掉电均不工作。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ACTIVE_TIME_OBSERVATIONS, DurationMeter } from '../../world/duration.mjs';
import { TIME_EPSILON_US } from '../../world/port.mjs';
import { num, oneOf } from '../define.mjs';

export const switchActuator = {
  type: 'switch-actuator', needs: ['gpio-out'], pins: ['pin'],
  params: {
    kind: oneOf(['buzzer-active', 'relay', 'vibration', 'mosfet-load', 'fan']),
    activeLevel: oneOf(['high', 'low']),
    minPulseUs: { ...num(0, Number.MAX_SAFE_INTEGER, 0), unit: 'µs' },
  },
  observations: [{ path: 'on', type: 'boolean', unit: null }, ...ACTIVE_TIME_OBSERVATIONS],
  create(io) {
    const { minPulseUs, activeLevel } = io.params;
    const active = activeLevel === 'high' ? 1 : 0;
    const meter = new DurationMeter();
    let pending = null;
    let reported = false;
    const state = () => meter.state(io.nowUs(), io.timing);
    const summary = () => meter.summary(io.nowUs(), io.timing);
    const report = () => { reported = true; io.emit('switch-actuator', summary()); };

    function begin(us, emit) {
      if (minPulseUs === 0) {
        meter.set(true, us);
        if (emit) report();
        return;
      }
      /* 真正达到阈值才发布 on，但时长从有效边沿开始，而不是从定时器唤醒时算。 */
      const dueUs = us + minPulseUs;
      const cancel = io.at(dueUs, () => { pending = null; meter.set(true, us); report(); });
      pending = { us, dueUs, cancel };
    }

    function end(us) {
      if (pending) {
        pending.cancel();
        /* 两个带理想时刻的边沿可能在同一批抵达，落沿恰好等于阈值也应算一次。 */
        if (us + TIME_EPSILON_US >= pending.dueUs) meter.set(true, pending.us);
        pending = null;
      }
      if (meter.set(false, us)) report();
    }

    if (io.level('pin') === active) begin(io.nowUs(), false);
    io.onPin('pin', (level, us) => { if (level === active) begin(us, true); else end(us); });
    return {
      state,
      publish() {
        if (reported) return null;
        reported = true;
        return { kind: 'switch-actuator', data: summary() };
      },
      power(on) {
        if (!on) end(io.nowUs());
        else if (io.level('pin') === active) begin(io.nowUs(), true);
      },
    };
  },
};
