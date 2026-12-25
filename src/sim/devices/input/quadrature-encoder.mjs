/**
 * [INPUT]: 依赖 ../define。依据 Avago《AEDR-8300 Series Encoders》AV02-0088EN：p.2（每周期 4 个状态、标称各 90°e，高电平 180°e，N = 每转窗条对数）、
 *          p.3（输出波形：A 升、B 升、A 降、B 降）、p.4（计数频率 f = rpm × N / 60，最大 30 kHz；推荐负载 2.7 kΩ 上拉）、p.5（VOH 2.4 V / VOL 0.4 V，两路自带高低驱动）。
 * [OUTPUT]: 对外提供 quadratureEncoder（quadrature-encoder）设备定义：set rpm 连续转，move 走指定个数。
 * [POS]: sim/devices/input 的光电正交编码器；机械触点式的在 encoder.mjs。
 *        counts 是 A、B 状态变化数（每个窗条对 4 个，正 = A 领先 B），不是手册的 N。ppr 就是手册的 N，由码盘决定：芯片只定线密度（36 / 75 / 150 / 180 线每英寸），默认 75 是场景值。
 *        move 排队执行，期间连续转动暂停，走完接着转；转轴是机械的，断电照转，只释放引脚。
 *        只有标称波形：不建模相位与脉宽误差、上升下降时间和 AEDR-8310 单路型。上电时在哪个状态由码盘停的位置决定，场景从 A、B 都低开始。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { actionArgs, actionValues, flag, inputs, int, num, observe } from '../define.mjs';

const MAX_CYCLE_HZ = 30_000;
const STATES = [[0, 0], [1, 0], [1, 1], [0, 1]]; // 状态 → [A, B]，正转依次向后
const MAX_RPM = 30_000;
const rpmLimit = (ppr) => Math.min(MAX_RPM, (MAX_CYCLE_HZ * 60) / ppr);
const MOVE = { counts: int(-1_000_000, 1_000_000), hz: num(1, 50_000, 1000) };
const setParams = (params) => {
  const limit = params?.ppr ? rpmLimit(params.ppr) : MAX_RPM;
  return inputs({ rpm: num(-limit, limit, 0) }, { rpm: ['rpm', 'Continuous shaft speed (positive = A leads B). The encoder follows up to 30 kHz = rpm x ppr / 60.'] });
};

export const quadratureEncoder = {
  type: 'quadrature-encoder', chips: ['AEDR-8300', 'AEDR8300'], needs: ['gpio-in'], pins: ['a', 'b'], actions: ['set', 'move'],
  params: { ppr: int(1, 10_000, 75), pullup: flag(false), rpm: num(-MAX_RPM, MAX_RPM, 0) },
  checkParams: ({ ppr, rpm }) => (Math.abs(rpm) > rpmLimit(ppr) ? `rpm x ppr / 60 is above the ${MAX_CYCLE_HZ} Hz count frequency limit (max ${rpmLimit(ppr)} rpm at ppr ${ppr})` : null),
  setParams,
  validate: { move: actionArgs(MOVE, { describe: true }) },
  observations: observe({ number: 'rpm ppr counts phase pending hz', boolean: 'a b moving' }, { rpm: 'rpm', hz: 'Hz' }),
  create(io) {
    const { ppr, pullup } = io.params;
    let { rpm } = io.params;
    let counts = 0; let powered = true; let dueUs = null; let cancel = null;
    const moves = []; // { left（带符号）, hz }
    const phase = () => ((counts % 4) + 4) % 4;
    /* 此刻的带符号状态频率：先走完排队的 move，再按 rpm 连续转 */
    const rate = () => (moves.length ? Math.sign(moves[0].left) * moves[0].hz : (rpm * ppr * 4) / 60);
    const output = () => STATES[phase()].forEach((level, i) => io.drive(i ? 'b' : 'a', powered ? level : null));
    const pull = () => { if (pullup) for (const key of ['a', 'b']) io.wirePull(key, powered ? 1 : null); };
    /* 从 fromUs 起排下一次变化；用绝对时刻，所以长时间连续转不累积误差 */
    const schedule = (fromUs) => {
      cancel?.(); cancel = null;
      const hz = Math.abs(rate());
      if (!hz) return;
      dueUs = fromUs + 1e6 / hz;
      cancel = io.handAfter(Math.max(0, dueUs - io.nowUs()), step);
    };
    function step() {
      const direction = Math.sign(rate());
      counts += direction;
      if (moves.length && !(moves[0].left -= direction)) moves.shift();
      output();
      io.mark();
      schedule(dueUs);
    }
    pull(); output(); schedule(io.nowUs());
    return {
      state: () => ({
        rpm, ppr, counts, phase: phase(), pending: moves.reduce((sum, m) => sum + m.left, 0), hz: Math.abs(rate()),
        a: STATES[phase()][0] === 1, b: STATES[phase()][1] === 1, moving: rate() !== 0,
      }),
      power(on) { powered = on; pull(); output(); },
      actions: {
        set(args) {
          if (args.rpm === undefined) return;
          rpm = args.rpm;
          if (!moves.length) schedule(io.nowUs());
        },
        move(args) {
          const { counts: left, hz } = actionValues(MOVE, args);
          if (!left) return;
          moves.push({ left, hz });
          if (moves.length === 1) schedule(io.nowUs());
        },
      },
    };
  },
};
