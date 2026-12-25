/**
 * [INPUT]: 无依赖；io 由调用的设备传入。
 * [OUTPUT]: shaft（一阶响应的转轴：解析积分转速与圈数，每转 marksPerRev 条刻线，走过时按解出的时刻回调），quadrature（两路正交输出），openDrainPulses（测速脉冲输出）。
 * [POS]: sim/devices/output 中会转的器件（dc-motor、pwm-fan、bldc-hall-driver）共用的运动与测速信号；转速往哪走由各器件决定。
 *        正交输出依据 Pololu 25D Metal Gearmotors 数据手册 Rev 2.0（July 2026）第 4 页（每转计数按 A、B 两路的全部边沿计）与第 5 页（A、B 为约差 90° 的方波，
 *        单路单沿数 × 电机转频 = A 相频率，方向由边沿先后得出）。手册没写哪一路在正转时领先：这里取 A 领先为 forward，接反 A、B 或电机两线即相反。
 *        占空比偏差与相位偏差不建模。上拉式输出（pullup）依据 Pololu 3081 编码器商品页：传感器只拉低，高电平由板上 10 kΩ 上拉给出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const MS_PER_MIN = 60_000;
/* 最远看这么久以后的刻线；转轴在动时至少这么久规划一次 */
const HORIZON_US = 50_000;

/* ω(t) = target + (w0 − target)·e^{−t/tau}（rpm、ms）；turns(t) 是 ∫ω dt，单位转；tau = 0 是立即到位 */
const firstOrder = (w0, target, tau) => {
  const gap = tau > 0 ? w0 - target : 0;
  return {
    rpm: (ms) => target + (gap && gap * Math.exp(-ms / tau)),
    turns: (ms) => (target * ms + (gap && gap * tau * (1 - Math.exp(-ms / tau)))) / MS_PER_MIN,
    /* 转速过零的时刻；不过零为 Infinity */
    zeroMs: gap && w0 * target < 0 ? tau * Math.log(gap / -target) : Infinity,
  };
};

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

/* 从现在起 horizonMs 内先碰到上面还是下面的刻线：[毫秒, +1 | −1]，都碰不到返回 null。up ≥ 0 ≥ down 是到两条刻线的转数 */
function nextMark(motion, up, down, horizonMs) {
  const turn = Math.min(motion.zeroMs, horizonMs);
  const spans = turn < horizonMs ? [[0, turn], [turn, horizonMs]] : [[0, horizonMs]];
  for (const [from, to] of spans) {
    const turned = motion.turns(to) - motion.turns(from);
    if (turned === 0) continue;
    const ms = reach(motion, turned > 0 ? up : down, from, to);
    if (ms !== null) return [ms, Math.sign(turned)];
  }
  return null;
}

/* 转轴。marksPerRev 为 0 时没有刻线。停在两条刻线正中间起步。
   刻线走到才算数：next 是规划好的下一条 [时刻, 方向]，advance 逐条消费，运动状态变过（drive / stop）或过了规划范围就重新规划 */
export function shaft(io, { marksPerRev = 0, onMark = () => {} } = {}) {
  let rpm = 0; let target = 0; let tau = 0; let revolutions = 0; let at = io.nowUs();
  let marks = 0; let next = null; let horizon = Infinity; let cancel = null;
  const idle = () => rpm === 0 && target === 0;

  const glide = (us) => {
    const ms = (us - at) / 1000;
    at = us;
    if (idle()) return;
    const motion = firstOrder(rpm, target, tau);
    revolutions += motion.turns(ms);
    rpm = motion.rpm(ms);
    if (Math.abs(rpm) < 1e-9) rpm = 0;
  };
  const plan = () => {
    next = null; horizon = Infinity;
    if (!marksPerRev || idle()) return;
    horizon = at + HORIZON_US;
    const offset = revolutions * marksPerRev + 0.5 - marks;
    const mark = nextMark(firstOrder(rpm, target, tau), Math.max(0, 1 - offset) / marksPerRev, -Math.max(0, offset) / marksPerRev, HORIZON_US / 1000);
    if (mark) next = [at + mark[0] * 1000, mark[1]];
  };
  const cross = () => {
    const [us, direction] = next;
    glide(us);
    marks += direction;
    onMark(marks, us);
    plan();
  };
  const advance = (us) => {
    while (at < us || (next && next[0] <= us)) {
      if (next && next[0] <= us) { cross(); continue; }
      glide(Math.min(us, horizon));
      if (at === horizon) plan();
    }
  };
  /* 只留一个定时器：等下一条刻线；这一段里没有刻线就等到规划范围的尽头再看 */
  const aim = () => {
    cancel?.();
    cancel = null;
    const us = next ? next[0] : horizon;
    if (us === Infinity) return;
    cancel = io.at(us, () => { cancel = null; advance(Math.max(us, io.nowUs())); aim(); });
  };
  const replan = () => { plan(); aim(); };
  return {
    advance,
    /* 从 us 起往 targetRpm 走，时间常数 tauMs（0 = 立即） */
    drive(targetRpm, tauMs, us) {
      advance(us);
      if (targetRpm === target && tauMs === tau) return;
      target = targetRpm; tau = tauMs;
      if (tau === 0) rpm = target;
      replan();
    },
    /* 断电：立即停住，圈数保留 */
    stop(us) { advance(us); rpm = 0; target = 0; at = Math.max(at, us); replan(); },
    get rpm() { return rpm; },
    get revolutions() { return revolutions; },
    get marks() { return marks; },
    get idle() { return idle(); },
  };
}

/* 计数每加一走一格：A、B = 00 → 10 → 11 → 01 → 00 */
const PHASES = [[0, 0], [1, 0], [1, 1], [0, 1]];

export function quadrature(io, [a, b], { pullup }) {
  const pins = [a, b].map((pin) => (io.has(pin) ? pin : null));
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
  return { mark(marks, us) { count = marks; show(us); }, power };
}

/* 开漏测速输出：每走过一条刻线换一次电平（拉低 / 释放），高电平由外部上拉给出 */
export function openDrainPulses(io, pin) {
  const wired = io.has(pin);
  return (marks, us) => { if (wired) io.drive(pin, marks % 2 === 0 ? null : 0, us); };
}
