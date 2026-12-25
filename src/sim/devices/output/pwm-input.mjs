/**
 * [INPUT]: 依赖 ../../world/frame 的 EdgeMeter；io 由调用的设备传入。
 * [OUTPUT]: pwmInput(io, pin, {idle, maxPeriodUs?, onChange})：一只速度控制脚的占空比与频率。
 * [POS]: sim/devices/output 中按占空比调速的器件（pwm-fan、bldc-hall-driver）共用；周期信号读占空比，稳定电平读 0 或 1，
 *        idle 是悬空时的电平（片内或板上的上下拉）。比 maxPeriodUs 慢的周期信号当作开和关，不平均。信号停下时也会通知。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EdgeMeter } from '../../world/frame.mjs';

export function pwmInput(io, pin, { idle, maxPeriodUs = Infinity, onChange }) {
  const meter = new EdgeMeter();
  const level = () => io.level(pin) ?? idle;
  const modulated = (us) => meter.active(us) && meter.highUs !== null && meter.periodUs < maxPeriodUs;
  let watching = false;
  /* 信号停在某个电平后不再有边沿：到它算停的时刻再看一次 */
  const watch = () => {
    if (watching || !meter.active(io.nowUs())) return;
    watching = true;
    io.at(meter.expiresUs, () => {
      watching = false;
      if (meter.active(io.nowUs())) watch(); else onChange(io.nowUs());
    });
  };
  io.onPin(pin, (_, us) => { meter.edge(level(), us); onChange(us); watch(); });
  return {
    level,
    duty: (us) => (modulated(us) ? Math.round((meter.highUs / meter.periodUs) * 1000) / 1000 : level()),
    /* 没有周期信号时为 0 */
    frequencyHz: (us) => (modulated(us) ? meter.frequencyHz(us) : 0),
    reset() { meter.reset(); watching = false; },
  };
}
