/**
 * [INPUT]: 依赖 ../define 的 flag、holdMs、int、num、oneOf、observe、actionArgs、actionValues。
 * [OUTPUT]: 对外提供 rotaryEncoder（机械增量旋转编码器带按压开关：Alps EC11 系列、KY-040 模块）设备定义（rotate、press、release、hold；参数不合规格或没接 sw 就按压，在调度前以 SIM_CIRCUIT_INVALID 失败）。
 * [POS]: sim/devices/input 的机械触点输入；A、B 两路都是对公共端 C 的滑动触点，按压开关 D–E 另成一路，接通即把引脚接到 GND 或 VCC，读回电平由固件自己的上下拉决定（同 button）。
 *        依据 Alps Electric 公开产品目录「Encoder 11mm Size Metal Shaft Type EC11 Series」（pp.184–193：Products Line、Products Specifications、Output Wave、Sliding Noise）
 *        与 EC11E15244B2 网页规格书（同一输出波形与滑动噪声图）实现：
 *        每圈定位数与脉冲数是型号数据，一格定位走过 360° × 脉冲 / 定位的电角度；A、B 各在半个电周期内接通（ON）、半个断开（OFF），相差 phase 电角度。
 *        30 定位 15 脉冲（EC11B/EC11E/EC11G）：定位点上 A、B 同为 OFF 或同为 ON、逐格交替，顺时针 A 先变；20 定位 20 脉冲（EC11B）：每个定位点 A、B 都 OFF，顺时针 B 先变。
 *        目录未标相位差的数值与公差，默认 60° 取自 p.193 输出波形图的比例：30/15 型两次变化落在两定位点之间的三等分点（20/20 型落在约 1/6、1/3、2/3、5/6 处）；
 *        各路接通区以定位点为中心对称，phase 只改变化点的位置，不改定位点上的状态。18/9、36/18 型的 B 在定位点上不确定（目录原文），不建模；无定位型不建模。
 *        rotate 按 detents（带符号，正 = 顺时针）与 speed（定位/秒，默认 10）匀速转动，下达时就排进机械时间线：起点 = max(此刻, 上一段转动的终点)，每次触点变化都在绝对时刻上。
 *        quadrature 是带符号的 A、B 变化次数（四倍频计数，顺时针为正），静止时 = position × 4 × 脉冲 / 定位。
 *        触点抖动可选、默认关：bounce 毫秒内按 新/旧/新/旧/新 四等分抖两次再稳定，同一路的下一次变化截断前一次的抖动；目录给的上限是 5 kΩ、360°/s 下 bounce 2 ms、chattering 2–3 ms。
 *        pullups 模拟模块自带的 A、B 上拉（KY-040 模块原理图：CLK、DT 各一只电阻接 +，随模块供电通断），只能与 C 接 GND 合用；SW 的上拉各家模块装法不一，不建模，交给固件。
 *        供电：目录对这个无源件没有供电概念，转轴和按键的手与供电无关。断电（设备或 MCU）只释放引脚、取消定时器；转动照原定的绝对时刻走，按住的开关一直按着，hold 到点照松，
 *        断电期间下达的 rotate、press、release、hold 照样作用在同一条机械时间线上。A、B、SW 都是机械触点（io.contact）：断电期间补齐的变化只记进触点状态（不抖动，turned/release 事件在补齐时发），
 *        上电时先把断电期间该发生的变化按顺序补上，世界层再按此刻的转轴位置（含一格中途）与开关状态重新接通触点（HOST_CONTRACT §12），之后按原时间线接着排后面的变化；断电期间读 state()、发布时也先这样补齐。
 *        rotate、hold 的参数非法按用法错误失败，什么都不改；没接 sw 时按压类动作也按用法错误失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { actionArgs, actionValues, flag, holdMs, int, num, oneOf, observe } from '../define.mjs';

/* 型号差异是数据：每圈定位数、脉冲数、顺时针先变的那一路 */
const VARIANTS = {
  '30d15p': { detents: 30, pulses: 15, cwLeads: 'a' },
  '20d20p': { detents: 20, pulses: 20, cwLeads: 'b' },
};
const CONTACTS = ['a', 'b'];
/* 抖动：窗口四等分，第 1、3 个点回到旧状态，第 2、4 个点回到新状态 */
const BOUNCE_SLICES = 4;
const MAX_DETENTS = 1_000_000;

/* 动作参数与电路参数同一套规格形状（define.mjs 的 actionArgs），由 validate 在调度前校验 */
const ACTION_ARGS = {
  rotate: {
    detents: { ...int(-MAX_DETENTS, MAX_DETENTS), check: (v) => Number.isInteger(v) && v !== 0 && Math.abs(v) <= MAX_DETENTS, hint: `non-zero integer -${MAX_DETENTS}..${MAX_DETENTS}` },
    speed: num(0.1, 1000, 10),
  },
  hold: { ms: holdMs(50) },
};
/* 按压类动作要接了 sw（按压开关）才有意义 */
const switchWired = (action) => (args, params, pins) => (pins.sw === undefined ? `${action} needs the sw pin wired` : null);
const ACTION_CHECKS = {
  rotate: actionArgs(ACTION_ARGS.rotate),
  press: switchWired('press'),
  release: switchWired('release'),
  hold: (args, params, pins) => switchWired('hold')(args, params, pins) ?? actionArgs(ACTION_ARGS.hold)(args),
};

export const rotaryEncoder = {
  type: 'rotary-encoder', needs: ['gpio-in'], pins: ['a', 'b'], optionalPins: ['sw'], actions: ['rotate', 'press', 'release', 'hold'],
  validate: ACTION_CHECKS,
  observations: observe({string: 'variant', number: 'position quadrature presses pending', boolean: 'a b pressed turning'}),
  params: {
    variant: oneOf(Object.keys(VARIANTS), '20d20p'), phase: num(10, 170, 60), to: oneOf(['gnd', 'vcc'], 'gnd'),
    bounce: num(0, 3, 0), pullups: flag(false),
  },
  checkParams: ({ pullups, to }) => (pullups && to === 'vcc' ? 'pullups pull A and B up to VCC, so the common terminal C must go to GND (to: "gnd")' : null),
  create(io) {
    const { variant, phase, to, bounce, pullups } = io.params;
    const model = VARIANTS[variant];
    const degPerDetent = (360 * model.pulses) / model.detents;
    const lag = model.cwLeads === 'a' ? 'b' : 'a';
    /* 每一路接通区的起点（电角度）；接通区长 180°，position 0 是 A、B 都 OFF 的定位点 */
    const onFrom = { [model.cwLeads]: 90 - phase / 2, [lag]: 90 + phase / 2 };
    const closed = to === 'gnd' ? 0 : 1;
    const bounceUs = bounce * 1000;

    let powered = true; let position = 0; let quadrature = 0; let pressed = false; let presses = 0;
    /* hold 的松开时刻（绝对微秒）；手的动作与供电无关，断电也保留 */
    let releaseAt = null;
    let timer = null; let holdTimer = null; let pubPos = NaN; let pubQuad = NaN;
    /* 机械时间线：排好的转动 { t0, stepUs, dir, count, done, edge }，t0 是绝对时刻；done = 这一段已到达的定位数，edge = 当前这一格已发生的触点变化数 */
    const plan = [];
    const on = { a: false, b: false };
    const chatter = { a: [], b: [] };

    const drive = (key) => io.contact(key, on[key] ? closed : null);
    const stopChatter = (key) => { for (const cancel of chatter[key].splice(0)) cancel(); };
    /* 把一路触点的新状态送到引脚，按需抖动 */
    const output = (key) => {
      stopChatter(key); drive(key);
      for (let i = 1; i <= BOUNCE_SLICES && bounceUs > 0; i++) {
        const level = (i % 2 === 1) !== on[key];
        chatter[key].push(io.after((bounceUs * i) / BOUNCE_SLICES, () => io.contact(key, level ? closed : null)));
      }
    };

    /* 从定位 0 向 dir 走一格途中的触点变化，按走过的比例排序；每格电角度均为 180° 的整数倍，因此各格比例相同 */
    const crossings = (dir) => {
      const lo = Math.min(0, dir) * degPerDetent; const hi = lo + degPerDetent; const out = [];
      for (const key of CONTACTS) {
        for (let e = onFrom[key] + 180 * Math.ceil((lo - onFrom[key]) / 180); e < hi; e += 180) {
          if (e > lo) out.push({ key, frac: Math.abs(e / degPerDetent) });
        }
      }
      return out.sort((x, y) => x.frac - y.frac);
    };
    const crossingsPos = crossings(1);
    const crossingsNeg = crossings(-1);
    /* 时间线上的下一件机械事件：当前这一格里还没发生的触点变化，否则是到达下一个定位点 */
    const next = () => {
      const job = plan[0];
      if (!job) return null;
      const startAt = job.t0 + job.done * job.stepUs;
      const edge = (job.dir > 0 ? crossingsPos : crossingsNeg)[job.edge];
      return edge ? { at: startAt + edge.frac * job.stepUs, key: edge.key } : { at: startAt + job.stepUs, key: null };
    };
    /* 执行一件机械事件；live 为真时按需抖动地送到引脚，补齐（断电期间到点的）只记进触点状态，不抖动 */
    const apply = ({ key }, live) => {
      const job = plan[0];
      if (key) { job.edge++; on[key] = !on[key]; quadrature += job.dir; if (live) output(key); else drive(key); return; }
      position += job.dir; job.done++; job.edge = 0;
      io.mark();
      if (job.done < job.count) return;
      plan.shift();
      io.emit('turned', { detents: job.dir * job.count, position, quadrature });
    };
    /* 通电时逐件排定时器，每件都在自己的绝对时刻 */
    const schedule = () => {
      const e = next();
      timer = e && io.after(Math.max(0, e.at - io.nowUs()), () => { timer = null; apply(e, true); schedule(); });
    };
    const pending = () => plan.reduce((sum, job) => sum + job.dir * (job.count - job.done), 0);

    const press = (down) => {
      if (down === pressed) return;
      pressed = down;
      if (down) presses++;
      io.contact('sw', down ? closed : null);
      io.emit(down ? 'press' : 'release', { presses });
    };
    /* hold 到点松开；断电期间到点的在补齐时按时间顺序松开 */
    const expire = (t) => { if (releaseAt !== null && releaseAt <= t) { releaseAt = null; press(false); } };
    const armHold = () => {
      if (releaseAt !== null) holdTimer = io.after(Math.max(0, releaseAt - io.nowUs()), () => { holdTimer = null; expire(releaseAt); });
    };
    const stopHold = () => { holdTimer?.(); holdTimer = null; releaseAt = null; };

    /* 断电期间转轴与手照常动作：到 t 为止该发生的变化按时间顺序补上，不送引脚 */
    const catchUp = (t) => {
      for (let e = next(); e && e.at <= t; e = next()) { expire(e.at); apply(e, false); }
      expire(t);
    };
    const sync = () => { if (!powered) catchUp(io.nowUs()); };
    const pull = () => { if (pullups) for (const key of CONTACTS) io.wirePull(key, powered ? 1 : null); };
    pull();

    return {
      state: () => {
        sync();
        return { variant, position, quadrature, a: on.a, b: on.b, pressed, presses, turning: plan.length > 0, pending: pending() };
      },
      publish() {
        sync();
        if (position === pubPos && quadrature === pubQuad) return null;
        pubPos = position; pubQuad = quadrature;
        return { kind: 'position', data: { position, quadrature } };
      },
      power: (up) => {
        powered = up;
        pull();
        if (!up) {
          timer?.(); holdTimer?.(); timer = null; holdTimer = null;
          for (const key of CONTACTS) stopChatter(key);
          return;
        }
        catchUp(io.nowUs());
        schedule(); armHold();
      },
      actions: {
        rotate: (a) => {
          const { detents, speed } = actionValues(ACTION_ARGS.rotate, a);
          sync();
          const now = io.nowUs(); const last = plan.at(-1);
          const t0 = last ? Math.max(now, last.t0 + last.count * last.stepUs) : now;
          plan.push({ t0, stepUs: 1e6 / speed, dir: Math.sign(detents), count: Math.abs(detents), done: 0, edge: 0 });
          if (powered && !timer) schedule();
        },
        press: () => { sync(); stopHold(); press(true); },
        release: () => { sync(); stopHold(); press(false); },
        hold: (a) => {
          const { ms } = actionValues(ACTION_ARGS.hold, a);
          sync(); stopHold(); press(true);
          releaseAt = io.nowUs() + ms * 1000;
          if (powered) armHold();
        },
      },
    };
  },
};
