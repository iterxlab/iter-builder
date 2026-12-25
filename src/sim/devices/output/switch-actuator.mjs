/**
 * [INPUT]: 依赖 world/duration、world/frame 的 EdgeMeter、world/port 的时钟精度与设备的 GPIO 电平和供电。
 * [OUTPUT]: switch-actuator 设备定义：有效电平、可选最短脉冲、工作次数和时长、状态变化事件。
 * [POS]: 只建模有源蜂鸣器、继电器、振动马达、MOS 开关负载、风扇、泵、电磁铁、阀、雾化片的开关行为；浮空和掉电均不工作。
 *        泵、电磁铁、阀没有统一的器件手册，流量、吸合时间、行程都不建模，kind 只说明负载是什么，行为与其余 kind 相同。
 *        雾化片靠超声频率振荡工作，这里模拟的是带振荡电路的驱动板的开关脚：Seeed Grove - Water Atomization v1.0 产品页（105 ±5 kHz，板上 ETA1617 与 NE555）。
 *        固件直接用超声频率（20 kHz 以上）推雾化片时，开关模型说不出它起没起雾，计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ACTIVE_TIME_OBSERVATIONS, DurationMeter } from '../../world/duration.mjs';
import { EdgeMeter } from '../../world/frame.mjs';
import { TIME_EPSILON_US } from '../../world/port.mjs';
import { num, oneOf } from '../define.mjs';

const ULTRASONIC_HZ = 20_000;

/* 雾化片的脚上出现超声频率时上报一次；重新上电后再认 */
function discDrive(io, report) {
  const meter = new EdgeMeter(); let reported = false;
  io.onPin('pin', (level, us) => {
    if (level === null || reported) return;
    meter.edge(level, us);
    const frequencyHz = meter.frequencyHz(us);
    if (frequencyHz < ULTRASONIC_HZ) return;
    reported = true;
    report({ reason: 'atomizer driven at disc frequency; only the on/off pin of a driver board is modelled', frequencyHz });
  });
  return () => { meter.reset(); reported = false; };
}

export const switchActuator = {
  type: 'switch-actuator', needs: ['gpio-out'], pins: ['pin'],
  params: {
    kind: oneOf(['buzzer-active', 'relay', 'vibration', 'mosfet-load', 'fan', 'pump', 'solenoid', 'valve', 'atomizer']),
    activeLevel: oneOf(['high', 'low']),
    minPulseUs: { ...num(0, Number.MAX_SAFE_INTEGER, 0), unit: 'µs' },
  },
  observations: [{ path: 'on', type: 'boolean', unit: null }, { path: 'unmodeled', type: 'number', unit: null }, ...ACTIVE_TIME_OBSERVATIONS],
  create(io) {
    const { kind, minPulseUs, activeLevel } = io.params;
    const active = activeLevel === 'high' ? 1 : 0;
    const meter = new DurationMeter();
    let pending = null;
    let reported = false;
    let unmodeled = 0;
    const resetDisc = kind === 'atomizer' ? discDrive(io, (data) => { unmodeled++; io.emit('unmodeled', data); }) : null;
    const state = () => ({ ...meter.state(io.nowUs(), io.timing), unmodeled });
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
        if (!on) { end(io.nowUs()); resetDisc?.(); }
        else if (io.level('pin') === active) begin(io.nowUs(), true);
      },
    };
  },
};
