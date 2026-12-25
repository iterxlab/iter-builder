/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../../world/frame 的 EdgeMeter，./motor-encoder 的一阶运动与正交输出，../define 的 num/flag/observe/tiedParam/tiedProblem/tiedAndWired。
 * [OUTPUT]: 对外提供 dcMotor（dc-motor 设备定义：带减速箱的有刷直流电机，TT 减速电机为默认参数）。
 * [POS]: sim/devices/output 的电机执行端；只建机械转速，不建驱动逻辑——驱动逻辑在 h-bridge（motor.mjs），它的输出脚经虚拟网接到这里的 m1/m2，
 *        也可以把 m1/m2 直接接两只 MCU 脚；一端固定接在电源轨上时（低侧开关：一端接电源、一端接 low-side-switch 的 drain 虚拟网）
 *        那一端不接线，用 tied（与 h-bridge 同一参数，define.mjs）声明它的固定电平 {m1|m2: 0|1}；每一端必须恰好“接线”或“tied”二选一，
 *        两端都 tied 没有任何驱动、拒收。两端电平决定驱动态：m1 高 m2 低 = forward、反之 reverse、同电平 = brake（短路制动）、任一端高阻 = coast。
 *        **这是近似模型，不是测量值**：输出轴转速按一阶响应逼近目标（驱动时目标 = ±noLoadRpm × volts / ratedVolts，制动与滑行目标 0，
 *        时间常数分别为 tauMs、tauMs、coastTauMs），两次边沿之间按解析式积分转速与圈数，所以 kHz PWM 自然平均成按占空比的转速。
 *        参数取值是常见 TT 黄色减速电机的量级（6 V 空载约 200 rpm、1:48 减速），不是某个具体批次的标称。
 *        encoderPpr > 0 时带正交编码器（encA/encB，依据见 motor-encoder.mjs）：encoderPpr 是单路每转的脉冲数（手册的 CPR ÷ 4），默认装在电机轴上，
 *        encoderOnOutputShaft 装在输出轴上；encoderPullup 是只拉低、靠上拉给高电平的输出。每个边沿的时刻由一阶运动方程解出，不按固定步长取样。
 *        不建模：负载转矩与堵转电流、反电动势、电压随电流跌落、启动死区、齿隙。
 *        断电（设备供电关）立即停转，圈数与计数保留，编码器两路释放。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { EdgeMeter } from '../../world/frame.mjs';
import { flag, num, observe, tiedAndWired, tiedParam, tiedProblem } from '../define.mjs';
import { firstOrder, nextMark, quadrature } from './motor-encoder.mjs';

const TICK_US = 50_000;
const TERMINALS = ['m1', 'm2'];
const invalid = (message, fix) => fail('SIM_CIRCUIT_INVALID', message, { exit: EXIT.USAGE, fix });

/* 每一端恰好接线或 tied 之一，至少一端接线（否则电机没有任何驱动） */
function terminals(io) {
  const { tied } = io.params;
  const doubled = tiedAndWired(io);
  if (doubled.length) throw invalid(`device "${io.id}" (dc-motor): ${doubled.join(', ')} is both wired and tied to a rail`);
  const missing = TERMINALS.filter((pin) => !io.has(pin) && tied[pin] === undefined);
  if (missing.length) throw invalid(`device "${io.id}" (dc-motor): terminal ${missing.join(', ')} is neither wired nor tied`, 'wire it to a pin or net, or declare tied: {pin: 0 | 1} for the end on a supply rail');
  const wired = TERMINALS.filter((pin) => io.has(pin));
  if (!wired.length) throw invalid(`device "${io.id}" (dc-motor): both terminals are tied, nothing drives the motor`, 'wire at least one terminal to a pin or net');
  return wired;
}

/* 编码器两路至少接一路才需要驱动脚，不接也计数；接了线却没给每转脉冲数，波形无从得出 */
function shaftEncoder(io) {
  if (io.params.encoderPpr > 0) return quadrature(io, { pullup: io.params.encoderPullup });
  const pins = ['encA', 'encB'].filter((pin) => io.has(pin));
  if (pins.length) throw invalid(`device "${io.id}" (dc-motor): ${pins.join(', ')} is wired but encoderPpr is 0`, 'set encoderPpr to the pulses per revolution of one channel (counts per revolution / 4)');
  return null;
}

export const dcMotor = {
  type: 'dc-motor', needs: ['gpio-out'], pins: [], optionalPins: [...TERMINALS, 'encA', 'encB'],
  observations: observe({ number: 'rpm motorRpm revolutions dutyPct encoderCounts encoderHz', string: 'direction drive' },
    { rpm: 'rpm', motorRpm: 'rpm', revolutions: 'rev', dutyPct: '%', encoderHz: 'Hz' }),
  params: {
    ratedVolts: num(0.5, 48, 6), volts: num(0, 48, 6), noLoadRpm: num(1, 100_000, 200),
    gearRatio: num(1, 10_000, 48), tauMs: num(0.1, 60_000, 80), coastTauMs: num(0.1, 600_000, 240),
    encoderPpr: num(0, 100_000, 0), encoderOnOutputShaft: flag(false), encoderPullup: flag(false),
    tied: tiedParam('terminal fixed to a supply rail instead of wired, {m1 | m2: 0 | 1} (low-side switch: the end on the supply)'),
  },
  checkParams: ({ tied }) => tiedProblem(tied, TERMINALS, 'dc-motor'),
  create(io) {
    const { ratedVolts, volts, noLoadRpm, gearRatio, tauMs, coastTauMs, tied, encoderPpr, encoderOnOutputShaft, encoderPullup } = io.params;
    const wired = terminals(io);
    const encoder = shaftEncoder(io);
    /* 输出轴每转走过的刻线数：A、B 全部边沿 */
    const marksPerRev = 4 * encoderPpr * (encoderOnOutputShaft ? 1 : gearRatio);
    const hasM1 = io.has('m1'); const hasM2 = io.has('m2');
    const tiedM1 = tied.m1; const tiedM2 = tied.m2;
    const maxRpm = noLoadRpm * (volts / ratedVolts);
    const meter = new EdgeMeter();
    let on = true; let rpm = 0; let revolutions = 0; let at = io.nowUs(); let drive = 'coast'; let driveSign = 0; let driving = false;
    let ticking = false; let published = null;

    const syncDrive = () => {
      const a = hasM1 ? io.level('m1') : tiedM1;
      const b = hasM2 ? io.level('m2') : tiedM2;
      if (a === null || b === null) { drive = 'coast'; driveSign = 0; }
      else if (a === b) { drive = 'brake'; driveSign = 0; }
      else if (a === 1) { drive = 'forward'; driveSign = 1; }
      else { drive = 'reverse'; driveSign = -1; }
    };
    const motion = () => firstOrder(rpm, driveSign * maxRpm, drive === 'coast' ? coastTauMs : tauMs);
    /* 从 at 积分到 us：ω(t) = target + (ω0 − target)·e^{−Δ/τ}，圈数 += ∫ω dt / 60 */
    const glide = (us) => {
      const dt = (us - at) / 1000;
      at = us;
      if (!on || (rpm === 0 && driveSign === 0)) return;
      const m = motion();
      revolutions += m.turns(dt);
      rpm = m.rpm(dt);
      if (Math.abs(rpm) < 1e-9) rpm = 0;
    };
    /* 编码器：从 at 起一个滴答内的下一条刻线 [时刻, 方向]，走到才算数；运动状态变过就重新规划。停在两条刻线正中间起步 */
    let next = null; let horizon = at; let cancel = null;
    const plan = () => {
      next = null; horizon = Infinity;
      if (!on || (rpm === 0 && driveSign === 0)) return;
      horizon = at + TICK_US;
      const offset = revolutions * marksPerRev + 0.5 - encoder.count();
      const mark = nextMark(motion(), Math.max(0, 1 - offset) / marksPerRev, -Math.max(0, offset) / marksPerRev, TICK_US / 1000);
      if (mark) next = [at + mark[0] * 1000, mark[1]];
    };
    const cross = () => {
      const [us, direction] = next;
      glide(us);
      encoder.step(direction, us);
      plan();
    };
    const advance = (us) => {
      if (!encoder) { if (us > at) glide(us); return; }
      while (at < us || (next && next[0] <= us)) {
        if (next && next[0] <= us) { cross(); continue; }
        glide(Math.min(us, horizon));
        if (at === horizon) plan();
      }
    };
    const aim = () => {
      cancel?.();
      cancel = null;
      if (!next) return;
      const [us] = next;
      cancel = io.at(us, () => { cancel = null; advance(Math.max(us, io.nowUs())); aim(); });
    };
    /* 驱动态或供电变过之后 */
    const replan = () => { if (encoder) { plan(); aim(); } };
    const onTick = () => {
      ticking = false;
      advance(io.nowUs());
      replan();
      io.mark();
      if (rpm !== 0 || driveSign !== 0) tick();
    };
    const tick = () => {
      if (ticking || !on) return;
      ticking = true;
      io.after(TICK_US, onTick);
    };
    const onEdge = (_l, us) => {
      advance(us);
      syncDrive();
      replan();
      const now = driveSign !== 0;
      if (now !== driving) { driving = now; meter.edge(driving ? 1 : 0, us); }
      io.mark();
      tick();
    };
    for (const pin of wired) io.onPin(pin, onEdge);
    syncDrive();

    const direction = () => (rpm > 1e-6 ? 'forward' : rpm < -1e-6 ? 'reverse' : 'stopped');
    const dutyPct = (now) => (meter.active(now) ? meter.dutyPct(now) : driveSign !== 0 ? 100 : 0);
    const state = () => {
      const now = io.nowUs();
      advance(now);
      return { rpm, motorRpm: rpm * gearRatio, direction: direction(), drive, revolutions, dutyPct: on ? dutyPct(now) : 0,
        encoderCounts: encoder ? encoder.count() : null, encoderHz: encoder ? Math.abs(rpm) * marksPerRev / 240 : null };
    };
    return {
      state,
      publish() {
        const s = state();
        const key = `${s.drive}|${Math.round(s.rpm * 10)}`;
        if (key === published) return null;
        published = key;
        return { kind: 'motor', data: { rpm: s.rpm, direction: s.direction, drive: s.drive, revolutions: s.revolutions } };
      },
      power(power) {
        advance(io.nowUs());
        on = power;
        encoder?.power(power);
        if (!power) { rpm = 0; meter.reset(); driving = false; replan(); return; }
        at = io.nowUs();
        syncDrive();
        replan();
        tick();
      },
    };
  },
};
