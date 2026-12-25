/**
 * [INPUT]: 无依赖。
 * [OUTPUT]: 对外提供 plan({from, to, startUs, speed, acceleration}) → {to, endUs, at(us) → {position, speed}, shape}；速度单位 步/秒，加速度 步/秒²（Infinity = 不限）。
 * [POS]: sim/devices/uart/bus-servo 的运动：从静止出发的梯形速度曲线，走不到最高速时是三角形；加速度不限时匀速。只有运动学，没有负载、惯量与过冲。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export function plan({ from, to, startUs, speed, acceleration = Infinity }) {
  const distance = Math.abs(to - from);
  const sign = Math.sign(to - from);
  const peak = Math.min(speed, acceleration === Infinity ? speed : Math.sqrt(distance * acceleration));
  const ramp = acceleration === Infinity ? 0 : peak / acceleration;
  const seconds = distance === 0 ? 0 : distance / peak + ramp;
  const travelled = (t) => {
    if (t < ramp) return acceleration * t * t / 2;
    if (t > seconds - ramp) return distance - acceleration * (seconds - t) ** 2 / 2;
    return peak * (t - ramp / 2);
  };
  const speedAt = (t) => (t < ramp ? acceleration * t : t > seconds - ramp ? acceleration * (seconds - t) : peak);
  return {
    to, endUs: startUs + seconds * 1e6, shape: ramp === 0 ? 'rectangular' : peak < speed ? 'triangular' : 'trapezoidal',
    at(us) {
      const t = (us - startUs) / 1e6;
      return t >= seconds ? { position: to, speed: 0 } : { position: from + sign * travelled(t), speed: sign * speedAt(t) };
    },
  };
}
