/**
 * [INPUT]: 依赖 node:util 的 isDeepStrictEqual。
 * [OUTPUT]: 对外提供 statePathReader(observations)（带 absent 的观测路径：表里缺的键读作声明值）、OPERATOR_NAMES、evaluateCheck(expect, report) / evaluateState(expect, state) → {device, path, at?, <算子>, ok, actual}、
 *           runsIssue(spec) / changesIssue(spec)（runs、changes 写法的问题描述或 null，circuit 规范化时用）、selectRuns、changeTimeline、CHANGE_TRENDS、
 *           windowCheck(expect) → {sample(state, us), result(reached)}（时间窗 always/ever/never；changes 记录目标每次变化的时刻并判断间隔）、unverifiable(expect, code) → ok:null 的结果、
 *           probeRecorder(probe) → {sample, result}（探针：只记值不判定）、unprobed(probe, code)。目标是设备（device）、MCU 引脚（pin）或屏上文字（text），结果按调用方的写法回显。
 * [POS]: sim/world 的断言叶子；断言是对设备状态路径的纯函数，算子查表，时间窗的模式也查表，新增算子或模式不新增分支。
 *        runs 判断区间表（DurationMeter 的 intervals：精确边沿，不依赖采样或发布节奏）：选出开始时刻落在 [from, to) 的段，核对段数、每段时长、段间间隔；
 *        changes 只用于 mode 'changes' 的时间窗：窗内目标值每变一次记一个时刻（世界层在设备标记变化的那一刻采样），核对变化次数、相邻变化的间隔与间隔趋势。
 *        level 只在“查不了”时由这里给出（'unverifiable' + code），其余由世界层按设备的到达路径补上。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { isDeepStrictEqual } from 'node:util';

/* [min, max] 闭区间；count 可写确切次数或 [min, max] */
const within = (value, [min, max]) => typeof value === 'number' && value >= min && value <= max;
const countOk = (n, want) => (Array.isArray(want) ? within(n, want) : n === want);
const isRange = (r) => Array.isArray(r) && r.length === 2 && r.every((x) => typeof x === 'number' && Number.isFinite(x)) && r[0] <= r[1];
const isCount = (c) => (Array.isArray(c) ? isRange(c) && c[0] >= 0 : Number.isInteger(c) && c >= 0);

/* 区间表里开始时刻在 [from, to) 的段，与相邻两段之间的间隔（后一段开始 - 前一段结束） */
export function selectRuns(intervals, { from = -Infinity, to = Infinity } = {}) {
  const runs = intervals.filter((r) => r.atMs >= from && r.atMs < to);
  const gaps = runs.slice(1).map((r, i) => +(r.atMs - (runs[i].atMs + runs[i].ms)).toFixed(3));
  return { runs, gaps };
}

function judgeRuns(actual, want) {
  if (!Array.isArray(actual)) return false;
  const { runs, gaps } = selectRuns(actual, want);
  if (want.count !== undefined && !countOk(runs.length, want.count)) return false;
  if (want.onMs && !runs.every((r) => within(r.ms, want.onMs))) return false;
  return !want.gapMs || gaps.every((g) => within(g, want.gapMs));
}

const RUN_KEYS = ['from', 'to', 'count', 'onMs', 'gapMs'];
export function runsIssue(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return 'runs must be an object such as {"from": 0, "to": 2000, "count": 3, "onMs": [450, 550], "gapMs": [200, 300]}';
  const unknown = Object.keys(spec).filter((k) => !RUN_KEYS.includes(k));
  if (unknown.length) return `runs has unknown ${unknown.map((k) => JSON.stringify(k)).join(', ')} (allowed: ${RUN_KEYS.join(', ')})`;
  for (const k of ['from', 'to']) if (spec[k] !== undefined && !(typeof spec[k] === 'number' && spec[k] >= 0)) return `runs.${k} must be a time in milliseconds`;
  if (spec.from !== undefined && spec.to !== undefined && spec.from >= spec.to) return 'runs.from must be before runs.to';
  if (spec.count !== undefined && !isCount(spec.count)) return 'runs.count must be a whole number or a [min, max] range';
  for (const k of ['onMs', 'gapMs']) if (spec[k] !== undefined && !isRange(spec[k])) return `runs.${k} must be a [min, max] range in milliseconds`;
  if (['count', 'onMs', 'gapMs'].every((k) => spec[k] === undefined)) return 'runs needs at least one of count, onMs, gapMs, so it could fail';
  return null;
}

/* changes：相邻变化间隔的趋势；decreasing / increasing 要求逐个不反向（容差内算持平）且首末确实变了 */
const TRENDS = {
  decreasing: (xs, tol) => xs.every((x, i) => i === 0 || x <= xs[i - 1] + tol) && xs.at(-1) < xs[0] - tol,
  increasing: (xs, tol) => xs.every((x, i) => i === 0 || x >= xs[i - 1] - tol) && xs.at(-1) > xs[0] + tol,
  nonincreasing: (xs, tol) => xs.every((x, i) => i === 0 || x <= xs[i - 1] + tol),
  nondecreasing: (xs, tol) => xs.every((x, i) => i === 0 || x >= xs[i - 1] - tol),
};
export const CHANGE_TRENDS = Object.keys(TRENDS);
const CHANGE_KEYS = ['count', 'intervalMs', 'trend', 'toleranceMs', 'mergeWithinMs'];
export function changesIssue(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return 'changes must be an object such as {"trend": "decreasing", "intervalMs": [80, 200], "mergeWithinMs": 20}';
  const unknown = Object.keys(spec).filter((k) => !CHANGE_KEYS.includes(k));
  if (unknown.length) return `changes has unknown ${unknown.map((k) => JSON.stringify(k)).join(', ')} (allowed: ${CHANGE_KEYS.join(', ')})`;
  if (spec.count !== undefined && !isCount(spec.count)) return 'changes.count must be a whole number or a [min, max] range';
  if (spec.intervalMs !== undefined && !isRange(spec.intervalMs)) return 'changes.intervalMs must be a [min, max] range in milliseconds';
  if (spec.trend !== undefined && !CHANGE_TRENDS.includes(spec.trend)) return `changes.trend must be one of ${CHANGE_TRENDS.join(', ')}`;
  for (const k of ['toleranceMs', 'mergeWithinMs']) if (spec[k] !== undefined && !(typeof spec[k] === 'number' && spec[k] >= 0)) return `changes.${k} must be a non-negative number of milliseconds`;
  if (['count', 'intervalMs', 'trend'].every((k) => spec[k] === undefined)) return 'changes needs at least one of count, intervalMs, trend, so it could fail';
  return null;
}

/* 变化时刻（毫秒）→ 合并 mergeWithinMs 内的连续变化（同一次重绘的多笔写入算一次）后的变化表与相邻间隔 */
export function changeTimeline(times, mergeWithinMs = 0) {
  const merged = [];
  for (const t of times) {
    if (!merged.length || t - merged.at(-1).last > mergeWithinMs) merged.push({ atMs: t, last: t });
    else merged.at(-1).last = t;
  }
  const at = merged.map((m) => m.atMs);
  return { changes: at, intervals: at.slice(1).map((t, i) => +(t - at[i]).toFixed(3)) };
}

function judgeChanges(actual, want) {
  if (!actual || !Array.isArray(actual.changes)) return false;
  const { changes, intervals } = actual;
  if (want.count !== undefined && !countOk(changes.length, want.count)) return false;
  if (want.intervalMs && !intervals.every((x) => within(x, want.intervalMs))) return false;
  if (want.trend) return intervals.length >= 2 && TRENDS[want.trend](intervals, want.toleranceMs ?? 0);
  return true;
}

const OPERATORS = {
  equals: (actual, want) => isDeepStrictEqual(actual, want),
  near: (actual, [want, tolerance]) => typeof actual === 'number' && Math.abs(actual - want) <= tolerance,
  min: (actual, want) => typeof actual === 'number' && actual >= want,
  max: (actual, want) => typeof actual === 'number' && actual <= want,
  matches: (actual, pattern) => new RegExp(pattern).test(String(actual)),
  runs: judgeRuns,
  /* 只在 mode 'changes' 的窗里求值：actual 是窗内的变化表（见 changesCheck），不是某一刻的值 */
  changes: judgeChanges,
};

export const OPERATOR_NAMES = Object.keys(OPERATORS);

const cloneValue = (v) => (v !== null && typeof v === 'object' ? structuredClone(v) : v);

function compilePath(path) {
  if (!path.includes('.')) return (root) => root?.[path];
  const keys = path.split('.');
  return (root) => {
    let value = root;
    for (let i = 0; i < keys.length; i++) {
      if (value == null) return undefined;
      value = value[keys[i]];
    }
    return value;
  };
}

const readPath = (root, path) => {
  if (!path.includes('.')) return root?.[path];
  const keys = path.split('.');
  let value = root;
  for (let i = 0; i < keys.length; i++) {
    if (value == null) return undefined;
    value = value[keys[i]];
  }
  return value;
};

/**
 * 设备状态的路径读取：观测声明里带 absent 的路径是按键取值的表（如 wifi-ap 的 mqtt.topics、mqtt.retained），表里没有的键读作声明的 absent 值
 * （没人发布过的主题 = {count: 0, last: null}，没有保留消息 = null），从这个缺省值再往下读，碰到 null 读作 null（last.payload 是 null，不是查不到）。
 * 点值断言、时间窗断言与探针都经同一个读取器，所以“主题还没出现”在任何断言形态下都是同一个事实。没有 absent 声明的设备与原来逐级读取相同。
 */
export function statePathReader(observations = []) {
  const maps = new Map();
  for (let i = 0; i < observations.length; i++) {
    const o = observations[i];
    if (Object.hasOwn(o, 'absent')) maps.set(o.path, o.absent);
  }
  if (!maps.size) return readPath;
  const compiled = new Map();
  const compile = (path) => {
    let fn = compiled.get(path);
    if (fn) return fn;
    const keys = path.split('.');
    const len = keys.length;
    const absents = new Array(len);
    let hasAny = false;
    let prefix = '';
    for (let i = 0; i < len; i++) {
      if (maps.has(prefix)) { absents[i] = maps.get(prefix); hasAny = true; }
      else absents[i] = undefined;
      prefix = i === 0 ? keys[0] : `${prefix}.${keys[i]}`;
    }
    if (!hasAny) {
      fn = compilePath(path);
    } else {
      fn = (root) => {
        let value = root; let defaulted = false;
        for (let i = 0; i < len; i++) {
          if (defaulted && value === null) return null;
          const absent = absents[i];
          const key = keys[i];
          if (absent !== undefined && value && typeof value === 'object' && !Object.hasOwn(value, key)) {
            value = cloneValue(absent); defaulted = true; continue;
          }
          value = value?.[key];
        }
        return value;
      };
    }
    compiled.set(path, fn);
    return fn;
  };
  const reader = (root, path) => compile(path)(root);
  reader.compile = compile;
  return reader;
}

const entriesOf = (expect) => {
  const out = [];
  for (let i = 0; i < OPERATOR_NAMES.length; i++) {
    const name = OPERATOR_NAMES[i];
    if (expect[name] !== undefined) out.push([name, OPERATORS[name]]);
  }
  return out;
};

function judge(expect, actual) {
  let count = 0;
  for (let i = 0; i < OPERATOR_NAMES.length; i++) {
    const name = OPERATOR_NAMES[i];
    if (expect[name] === undefined) continue;
    count++;
    if (!OPERATORS[name](actual, expect[name])) return false;
  }
  return count > 0;
}

/* 目标回显：设备断言 {device}，引脚断言 {pin}（按调用方写的名字） */
const targetEcho = (e) => (e.text !== undefined ? { text: e.text } : e.pin === undefined ? { device: e.device } : { pin: e.pin });

/* 结果里回显断言本身：时刻写法（at 或 from/to/mode）与算子，桌面端据此对上原始条目 */
function echo(expect) {
  const when = expect.from === undefined ? (expect.at === undefined ? {} : { at: expect.at }) : { from: expect.from, to: expect.to, mode: expect.mode };
  const wanted = Object.fromEntries(entriesOf(expect).map(([name]) => [name, expect[name]]));
  return { ...targetEcho(expect), path: expect.path, ...when, ...wanted };
}

export function evaluateState(expect, state, read = readPath) {
  const actual = read(state, expect.path);
  return { ...echo(expect), ok: judge(expect, actual), actual };
}

export const evaluateCheck = (expect, report) => evaluateState(expect, report[expect.device]?.state);

/** 查不了的断言：设备不被支持，或仿真在断言时刻之前就结束了。 */
export const unverifiable = (expect, code, extra = {}) => ({ ...echo(expect), ...extra, ok: null, actual: null, level: 'unverifiable', code });

/* 时间窗模式：decisive 表示这次采样一出现就定论，ok 是定论时与窗口走完仍未定论时的结果
 *   always：第一次不满足即失败；never：第一次满足即失败；ever：第一次满足即通过 */
const MODES = {
  always: { decisive: (hit) => !hit, decided: false, undecided: true },
  never: { decisive: (hit) => hit, decided: false, undecided: true },
  ever: { decisive: (hit) => hit, decided: true, undecided: false },
};

/** 'changes' 不在 MODES 里：它不逐次判定，窗口走完才对整张变化表求值（changesCheck） */
export const WINDOW_MODES = [...Object.keys(MODES), 'changes'];

function compileJudge(expect) {
  const entries = entriesOf(expect);
  if (!entries.length) return () => false;
  const checks = entries.map(([name, test]) => (
    name === 'matches'
      ? { want: new RegExp(expect.matches), test: (actual, re) => re.test(String(actual)) }
      : { want: expect[name], test }
  ));
  if (checks.length === 1) {
    const { want, test } = checks[0];
    return (actual) => test(actual, want);
  }
  return (actual) => {
    for (let i = 0; i < checks.length; i++) {
      if (!checks[i].test(actual, checks[i].want)) return false;
    }
    return true;
  };
}

/**
 * 时间窗断言的累加器：调用方在采样时刻喂入目标设备的 state()（微秒时刻），结束时取结果。
 * reached = 仿真走到了窗末；没走到又没定论时结果是 ok:null（CHECK_NOT_REACHED）。
 */
export function windowCheck(expect, read = readPath) {
  if (expect.mode === 'changes') return changesCheck(expect, read);
  const mode = MODES[expect.mode];
  const get = read === readPath ? compilePath(expect.path) : (read.compile ? read.compile(expect.path) : (state) => read(state, expect.path));
  const test = compileJudge(expect);
  let samples = 0; let last = null; let first = null;
  return {
    sample(state, us) {
      samples++;
      if (first) return;
      last = get(state);
      if (mode.decisive(test(last))) first = { us, actual: last };
    },
    result(reached) {
      if (first) return { ...echo(expect), ok: mode.decided, actual: first.actual, firstAt: first.us, samples };
      if (!reached) return unverifiable(expect, 'CHECK_NOT_REACHED', { samples });
      return { ...echo(expect), ok: mode.undecided, actual: last, samples };
    },
  };
}

/* 变化记录：窗首采样定初值，之后每次采样值与上一次不同就记下这一刻（值深比较）；窗口走完才求值。
 * 结果的 actual 是 {changes, intervals}（毫秒，合并后），另带 values（每次变化后的值，最多 CHANGE_VALUES_MAX 个，供回执对照） */
const CHANGE_VALUES_MAX = 64;
function changesCheck(expect, read) {
  const get = read === readPath ? compilePath(expect.path) : (read.compile ? read.compile(expect.path) : (state) => read(state, expect.path));
  let samples = 0; let started = false; let last; const times = []; const values = [];
  return {
    sample(state, us) {
      samples++;
      const raw = get(state) ?? null;
      if (started) {
        const same = (raw === null || typeof raw !== 'object') && (last === null || typeof last !== 'object')
          ? Object.is(raw, last)
          : isDeepStrictEqual(raw, last);
        if (!same) {
          const cloned = cloneValue(raw);
          times.push(us / 1000);
          if (values.length < CHANGE_VALUES_MAX) values.push(cloned);
          last = cloned;
        }
      } else {
        started = true;
        last = cloneValue(raw);
      }
    },
    result(reached) {
      if (!reached) return unverifiable(expect, 'CHECK_NOT_REACHED', { samples });
      const actual = changeTimeline(times, expect.changes.mergeWithinMs ?? 0);
      return { ...echo(expect), ok: judgeChanges(actual, expect.changes), actual, values, samples };
    },
  };
}

/* 探针回显：目标、路径与时机（at 或 from/to/every） */
function probeEcho(probe) {
  const when = probe.kind === 'window' ? { from: probe.from, to: probe.to, ...(probe.every === undefined ? {} : { every: probe.every }) } : probe.at === undefined ? {} : { at: probe.at };
  return { ...targetEcho(probe), path: probe.path, ...when };
}

/**
 * 探针记录器：只读不判。调用方在采样时刻喂入目标的 state()，结束时取 {…回显, values: [{us, value}], complete}；
 * complete = 仿真走到了探针的最后一个时刻。值是采样那一刻的深拷贝，之后状态再变也不影响已记下的值。
 */
export function probeRecorder(probe, read = readPath) {
  const get = read === readPath ? compilePath(probe.path) : (read.compile ? read.compile(probe.path) : (state) => read(state, probe.path));
  const values = [];
  return {
    sample(state, us) { values.push({ us, value: cloneValue(get(state) ?? null) }); },
    result(complete) { return { ...probeEcho(probe), values, complete }; },
  };
}

/** 查不了的探针：目标设备不被支持。 */
export const unprobed = (probe, code) => ({ ...probeEcho(probe), values: [], complete: false, level: 'unverifiable', code });
