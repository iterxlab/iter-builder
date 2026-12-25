/**
 * [INPUT]: 无依赖；io 由调用的设备传入。
 * [OUTPUT]: firstOrder（一阶转速的解析积分与“转过指定角度要多久”），quadrature（两路正交输出：计数、A/B 电平、断电与上电）。
 * [POS]: sim/devices/output 中 dc-motor 的编码器部分。依据 Pololu 25D Metal Gearmotors 数据手册 Rev 2.0（July 2026）第 4 页（每转计数按 A、B 两路的全部边沿计）
 *        与第 5 页（A、B 为约差 90° 的方波，单路单沿数 × 电机转频 = A 相频率，方向由边沿先后得出）。
 *        手册没写哪一路在正转时领先：这里取 A 领先为 forward，接反 A、B 或电机两线即相反。占空比偏差与相位偏差不建模。
 *        上拉式输出（pullup）依据 Pololu 3081 编码器商品页：传感器只拉低，高电平由板上 10 kΩ 上拉给出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const MS_PER_MIN = 60_000;

/* ω(t) = target + (w0 − target)·e^{−t/tau}（rpm、ms）；turns(t) 是 ∫ω dt，单位转 */
export const firstOrder = (w0, target, tau) => ({
  rpm: (ms) => target + (w0 - target) * Math.exp(-ms / tau),
  turns: (ms) => (target * ms + (w0 - target) * tau * (1 - Math.exp(-ms / tau))) / MS_PER_MIN,
  /* 转速过零的时刻；不过零为 Infinity */
  zeroMs: w0 * target < 0 ? tau * Math.log((w0 - target) / -target) : Infinity,
});

/* [from, to] 内 turns 单调，求 turns(t) = goal 的时刻：牛顿迭代，出界时改取中点；够不到返回 null */
function reach(motion, goal, from, to) {
  const start = motion.turns(from) - goal;
  const sign = Math.sign(motion.turns(to) - goal);
  if (start === 0) return from;
  if (sign === 0) return to;
  if (Math.sign(start) === sign) return null;
  let lo = from; let hi = to; let t = (from + to) / 2;
  for (let i = 0; i < 60 && hi - lo > 1e-9; i++) {
    const error = motion.turns(t) - goal;
    if (Math.sign(error) === sign) hi = t; else lo = t;
    const next = t - (error * MS_PER_MIN) / motion.rpm(t);
    if (Math.abs(next - t) < 1e-9 && next >= lo && next <= hi) return next;
    t = next > lo && next < hi ? next : (lo + hi) / 2;
  }
  return hi;
}

/* 从现在起 horizonMs 内先碰到上面还是下面的刻线：[毫秒, +1 | −1]，都碰不到返回 null。up > 0 > down 是到两条刻线的转数 */
export function nextMark(motion, up, down, horizonMs) {
  const turn = Math.min(motion.zeroMs, horizonMs);
  const spans = turn < horizonMs ? [[0, turn], [turn, horizonMs]] : [[0, horizonMs]];
  for (const [from, to] of spans) {
    const turned = motion.turns(to) - motion.turns(from);
    if (turned === 0) continue;
    const rising = turned > 0;
    const ms = reach(motion, rising ? up : down, from, to);
    if (ms !== null) return [ms, rising ? 1 : -1];
  }
  return null;
}

/* 计数每加一走一格：A、B = 00 → 10 → 11 → 01 → 00 */
const PHASES = [[0, 0], [1, 0], [1, 1], [0, 1]];

export function quadrature(io, { pullup }) {
  const pins = ['encA', 'encB'].map((pin) => (io.has(pin) ? pin : null));
  let count = 0;
  const show = (us) => {
    const levels = PHASES[((count % 4) + 4) % 4];
    for (let i = 0; i < 2; i++) if (pins[i]) io.drive(pins[i], pullup && levels[i] === 1 ? null : levels[i], us);
  };
  const power = (on) => {
    if (pullup) for (const pin of pins) if (pin) io.wirePull(pin, on ? 1 : null);
    if (on) show(io.nowUs());
  };
  power(true);
  return { count: () => count, step(direction, us) { count += direction; show(us); }, power };
}
