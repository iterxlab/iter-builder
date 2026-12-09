/**
 * [INPUT]: 依赖 ../define 的 int、observe，../../world/frame 的 EdgeMeter。
 * [OUTPUT]: 对外提供 uln2003Stepper（uln2003-stepper：ULN2003 达林顿阵列驱动的四相单极步进电机，28BYJ-48 一类）设备定义与 coilAngle(coils)。
 * [POS]: sim/devices/output 的四相步进驱动；固件直接拿 IN1..IN4 给相序（Arduino Stepper、AccelStepper FULL4WIRE/HALF4WIRE、手写相序表），
 *        模型由线圈通电组合算出定子磁场方向，只在数据手册能保证转子跟上的地方给出确定位置，其余给出可能的位置范围。依据：
 *        - TI ULN2003A 数据手册（SLRS027）：输入高电平时对应输出管导通、把负载拉到地；载板 OUTx 接电机第 x 相，公共端接电机红线（+5 V），
 *          所以 INx 高 = 第 x 相线圈通电，悬空或低 = 不通电。载板接法（ULN2003A-PCB 资料）：IN1→A 蓝、IN2→B 粉、IN3→C 黄、IN4→D 橙，
 *          A/C、B/D 各是一个绕组，所以 Stepper/AccelStepper 要按 IN1,IN3,IN2,IN4 传脚。
 *        - Kiatronics《28BYJ-48 – 5V Stepper Motor》：4 相、减速比 1/64、步距角 5.625°/64（八拍的一拍 5.625°），所以输出轴一圈 64 × 64 = 4096 拍（参数 halfStepsPerRev）；
 *          实际齿轮 (32/9)(22/11)(26/9)(31/10) = 63.684，约 4075.77 拍一圈（arduinoplusplus 2021-10-09 的拆机计算），按实物算角度时改参数。
 *          “Idle In-traction Frequency > 600 Hz”（空载牵入：从静止起步能跟上的拍频）与“Idle Out-traction Frequency > 1000 Hz”（空载牵出：运行中能跟上的拍频），
 *          按该手册的八拍步距理解为每秒拍数，即参数 pullInHz 600、pullOutHz 1000 的缺省值。手册给的是“大于”，取下限即保守的保证值。
 *        磁场方向按线圈的矢量和：第 k 相（k = 0..3 对应 IN1..IN4）在电角 90°·k，x = 相1 − 相3，y = 相2 − 相4；单相为 2k 拍、相邻两相 2k+1，
 *        三相时相对的两相抵消、等于中间那一相；对边两相或四相全通合成为零、没有转矩，与全不通电一样转子不动（保持在原处）。
 *        位置判定（只用上面两个手册频率，不引入任何时间常数）：
 *        - 一个通电组合保持满 1/pullInHz，或者紧接着一个已确定跟上的同方向的拍、保持满 1/pullOutHz，手册保证转子已到该磁场——这个组合“确定跟上”，位置定下。
 *        - 保持不到这么久就被换掉的组合（固件逐只写脚的中间态、超出手册频率的快拍）手册不保证转子跟上，也不保证没跟上。模型不据此前进或否认，
 *          而是记下磁场走过的路径：转子在“上一个确定位置”与路径上到过的磁场之间某处。等下一个确定跟上的组合到来，若路径上每个可能的转子位置离它都不到 180°
 *          （4 拍），转子按最短路径收敛到同一处，位置确定，中间态怎样都不影响结果（逐只写脚相邻两拍的情形都属此类，不需要任何阈值）；否则位置只能给出范围。
 *        - 线圈在确定跟上之前就全断（库写完最后一拍立即释放线圈）：转子停在已知位置与路径之间的某处，位置给出范围 positionRange、position 为 null。
 *        - 磁场反向 180° 时转向取决于惯量与负载：同样只给范围。
 *        范围从确定变成不确定时计一次 unmodeled 并发 unmodeled 事件，带可能范围与路径上各组合的保持时长（HOST_CONTRACT §9.1）；之后确定跟上的组合能收敛时范围回到一个值。
 *        首个确定跟上的磁场记为位置 0（模型不知道上电前转子的机械位置）；断电或全不通电，转子停在原处，位置保留（机械事实）。
 *        手册没给加速度限制：一串同方向、每拍不短于 1/pullOutHz 的拍按牵出频率一路确定跟上，不检查加速度。不建模：牵入/牵出转矩随负载的变化、线圈电流与发热、反电动势。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EdgeMeter } from '../../world/frame.mjs';
import { int, observe } from '../define.mjs';

const PHASES = ['in1', 'in2', 'in3', 'in4'];
const HALF_STEPS = 8; // 一个电周期 = 8 拍（4 相 × 2）
const REVERSE = 4; // 180°
/* 单位圆上 8 个方向（x = 相1 − 相3，y = 相2 − 相4）→ 拍号 */
const DIRECTIONS = { '1,0': 0, '1,1': 1, '0,1': 2, '-1,1': 3, '-1,0': 4, '-1,-1': 5, '0,-1': 6, '1,-1': 7 };

/* 4 线圈 16 种通电组合（(c0<<3)|(c1<<2)|(c2<<1)|c3）→ 磁场拍号 0..7，-1 = 合成为零 */
const COIL_ANGLE = new Int8Array(16).fill(-1);
for (let m = 0; m < 16; m++) {
  const x = ((m >> 3) & 1) - ((m >> 1) & 1);
  const y = ((m >> 2) & 1) - (m & 1);
  const a = DIRECTIONS[`${x},${y}`];
  if (a !== undefined) COIL_ANGLE[m] = a;
}

/** 线圈通电组合（[相1..相4] 的 0/1）→ 磁场方向的拍号 0..7，合成为零时 null。 */
export function coilAngle(coils) {
  const a = COIL_ANGLE[((coils[0] & 1) << 3) | ((coils[1] & 1) << 2) | ((coils[2] & 1) << 1) | (coils[3] & 1)];
  return a < 0 ? null : a;
}

const mod = (n) => ((n % HALF_STEPS) + HALF_STEPS) % HALF_STEPS;
/* 最短路径的方向差，取 −3..+4 */
const delta = (from, to) => { const d = mod(to - from); return d > REVERSE ? d - HALF_STEPS : d; };

export const uln2003Stepper = {
  type: 'uln2003-stepper', chips: ['ULN2003', 'ULN2003A'], needs: ['gpio-out'], pins: PHASES,
  params: {
    halfStepsPerRev: int(8, 1_000_000, 4096),
    pullInHz: { ...int(1, 1_000_000, 600), unit: 'Hz' },
    pullOutHz: { ...int(1, 1_000_000, 1000), unit: 'Hz' },
  },
  observations: [
    ...observe(
      { boolean: 'energized uncertain', number: 'steps stepRateHz lastStepAtMs unmodeled', string: 'coils', array: 'positionRange' },
      { stepRateHz: 'Hz', lastStepAtMs: 'ms' },
    ),
    { path: 'position', type: 'number', unit: null },
    { path: 'degrees', type: 'number', unit: '°' },
    { path: 'direction', type: 'string', unit: null },
  ],
  create(io) {
    const perRev = io.params.halfStepsPerRev;
    const pullInUs = 1e6 / io.params.pullInHz; const pullOutUs = 1e6 / io.params.pullOutHz;
    let on = true;
    /* 转子可能的位置 [lo, hi]（拍，绝对）；ref 是位置 0 对应的磁场拍号，null = 还没有确定跟上的磁场 */
    let lo = 0; let hi = 0; let ref = null;
    /* 自上一个确定位置以来磁场走过的路径（绝对拍位置）与各组合保持时长；ambiguous = 路径里出现过 180° */
    const path = []; let ambiguous = false;
    /* 当前组合：磁场绝对位置（没有磁场为 null）、开始时刻、是否已确定跟上 */
    let current = null; let confirmTimer = null;
    let lastDir = 0; let direction = null; let steps = 0; let lastStepUs = null; let unmodeled = 0; let pending = null; let published = null;
    const meter = new EdgeMeter();

    const coils = () => (on
      ? [io.level('in1') === 1 ? 1 : 0, io.level('in2') === 1 ? 1 : 0, io.level('in3') === 1 ? 1 : 0, io.level('in4') === 1 ? 1 : 0]
      : [0, 0, 0, 0]);
    const certain = () => lo === hi;
    /* 转子在 x 处、磁场为 field（拍号）时它会到的绝对位置：最短路径；正好 180° 时两边都可能 */
    const reach = (field, x) => { const d = delta(mod(x + ref), field); return Math.abs(d) === REVERSE ? [x + REVERSE, x - REVERSE] : [x + d]; };
    const span = () => {
      let low = lo; let high = hi;
      for (let i = 0; i < path.length; i++) {
        const at = path[i].at;
        if (at < low) low = at;
        if (at > high) high = at;
      }
      return [low, high];
    };
    const becomeUncertain = (reason) => {
      unmodeled++;
      io.emit('unmodeled', { reason, positionRange: [lo, hi], holdsUs: path.map((p) => Math.round(p.holdUs)) });
    };
    /* 组合确定跟上：转子从可能范围的任一处按最短路径收敛 */
    const confirm = (at) => {
      let low = lo; let high = hi;
      for (let i = 0; i < path.length; i++) {
        const pat = path[i].at;
        if (pat < low) low = pat;
        if (pat > high) high = pat;
      }
      const wasCertain = lo === hi; const from = lo;
      if (!ambiguous && at - low < REVERSE && high - at < REVERSE) {
        lo = at; hi = at;
        if (wasCertain && at !== from) {
          const d = at - from;
          steps += d < 0 ? -d : d; lastDir = d > 0 ? 1 : -1; direction = d > 0 ? 'forward' : 'reverse';
          lastStepUs = current.since; meter.edge(1, current.since);
        } else lastDir = 0;
      } else {
        const field = mod(at + ref);
        const next = [...reach(field, low), ...reach(field, high), ...(ambiguous ? [at, at - HALF_STEPS] : [])];
        [lo, hi] = [Math.min(...next), Math.max(...next)];
        lastDir = 0;
        if (wasCertain) becomeUncertain(ambiguous ? 'field reversed by 180 degrees: the rotor direction depends on inertia and load' : 'the field ran 180 degrees or more ahead of where the rotor could be');
      }
      path.length = 0; ambiguous = false; io.mark();
    };
    /* 当前组合满 needUs 即确定跟上（同一磁场延续时按剩余时长重排） */
    const arm = (pattern) => {
      confirmTimer?.(); confirmTimer = null;
      confirmTimer = io.after(Math.max(0, pattern.since + pattern.needUs - io.nowUs()), () => { confirmTimer = null; pattern.confirmed = true; confirm(pattern.at); });
    };
    /* 当前组合结束（被换掉或断电）：没确定跟上的进路径 */
    const close = (us) => {
      confirmTimer?.(); confirmTimer = null;
      if (!current || current.at === null || current.confirmed || ref === null) return;
      path.push({ at: current.at, holdUs: us - current.since });
    };
    const evaluate = () => {
      pending = null;
      const us = io.nowUs();
      const mask = on
        ? ((io.level('in1') === 1 ? 8 : 0) | (io.level('in2') === 1 ? 4 : 0) | (io.level('in3') === 1 ? 2 : 0) | (io.level('in4') === 1 ? 1 : 0))
        : 0;
      const a = COIL_ANGLE[mask];
      const field = a < 0 ? null : a;
      const previous = current;
      /* 线圈组合变了但磁场方向没变（如单相 ↔ 三相）：同一个磁场，保持时长接着算 */
      if (previous && field !== null && previous.field === field) return;
      close(us);
      if (field === null) {
        current = { at: null, field: null, since: us, confirmed: true };
        /* 无转矩：转子停在已知位置与路径之间某处 */
        if (path.length) {
          const wasCertain = lo === hi;
          [lo, hi] = span();
          if (wasCertain && lo !== hi) becomeUncertain('the coils were switched off before the datasheet guarantees the rotor followed the last patterns');
          path.length = 0; ambiguous = false;
        }
        lastDir = 0; io.mark();
        return;
      }
      if (ref === null) {
        current = { at: 0, field, since: us, confirmed: false };
        confirmTimer = io.after(pullInUs, () => { confirmTimer = null; ref = field; lo = 0; hi = 0; current.confirmed = true; io.mark(); });
        return;
      }
      /* 磁场的绝对位置沿路径累计（从上一个磁场走最短路径）；从无磁场开始时取离可能范围中点最近的那个 */
      const base = previous && previous.at !== null ? previous.at : Math.round((lo + hi) / 2);
      const d = delta(mod(base + ref), field);
      if (d === REVERSE || d === -REVERSE) ambiguous = true;
      const at = base + d;
      /* 牵出频率只用于运行中的下一拍：位置确定、上一拍确定跟上且有方向，这一拍与它同方向、不超过一个整步（2 拍），路径上的中间态都落在两者之间；
         其余（从静止、换向、跳拍、位置不确定）用牵入频率 */
      const stepTo = at - lo;
      let between = true;
      if (path.length) {
        const bLo = lo < at ? lo : at;
        const bHi = lo > at ? lo : at;
        for (let i = 0; i < path.length; i++) {
          const pat = path[i].at;
          if (pat < bLo || pat > bHi) { between = false; break; }
        }
      }
      const running = lo === hi && lastDir !== 0 && (stepTo > 0 ? 1 : stepTo < 0 ? -1 : 0) === lastDir && (stepTo < 0 ? -stepTo : stepTo) <= 2 && between && !ambiguous;
      const needUs = running ? pullOutUs : pullInUs;
      current = { at, field, since: us, confirmed: false, needUs };
      arm(current);
      io.mark();
    };
    /* 同一时刻落定的几只脚只看写完后的组合：时间为零的中间态不存在 */
    const changed = () => { if (!pending) pending = io.after(0, evaluate); };
    for (const key of PHASES) io.onPin(key, changed);

    const state = () => {
      const c = coils();
      const position = certain() && ref !== null ? lo : null;
      return {
        energized: coilAngle(c) !== null, coils: c.join(''), direction, position, positionRange: ref === null ? null : [lo, hi], uncertain: ref !== null && !certain(),
        steps, degrees: position === null ? null : +((position * 360) / perRev).toFixed(4), stepRateHz: meter.frequencyHz(io.nowUs()),
        lastStepAtMs: lastStepUs === null ? null : lastStepUs / 1000, unmodeled,
      };
    };
    return {
      state,
      publish() {
        const s = state();
        if (meter.active(io.nowUs())) io.mark();
        const key = `${s.energized}|${s.direction}|${s.position}|${s.positionRange}|${Math.round(s.stepRateHz)}`;
        if (key === published) return null;
        published = key;
        return { kind: 'stepper', data: { energized: s.energized, direction: s.direction, position: s.position, positionRange: s.positionRange, degrees: s.degrees, stepRateHz: s.stepRateHz } };
      },
      /* 断电：线圈全断，转子停在原处；位置是机械事实，保留 */
      power(power) { on = power; pending?.(); pending = null; meter.reset(); evaluate(); },
    };
  },
};
