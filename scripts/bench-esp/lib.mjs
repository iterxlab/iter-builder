/**
 * [INPUT]: 无（纯函数，不读文件、不跑模拟器）。
 * [OUTPUT]: 对外提供 compare.mjs 用到的全部判定与排版：常量（缺省样本集、轮数、虚拟时长、内存门槛、锁轮询间隔、可放行的差异名）、
 *           parseFixtures（"c3/snake" 记号 → {id, chip, fqbn, name}）、resolveProfiles（--profile 记号 → 样本）、resultOf（一次运行要比对的结果字段，与 bench-e7/bench.mjs 共用）、digestOf、median、
 *           compareEvents（去掉时间戳——事件的 us 与数据里的 us 字段——后逐条比内容，内容相同时给全部时间戳的最大偏移）、firstDiffLine、overshootOf（引擎 deadline-overshoot 错误的识别）、
 *           compareFixture（一个样本两边的速度与正确性对照 + 失败原因）、renderMarkdown（表格与剖析摘要）。
 * [POS]: scripts/bench-esp 的判定层；compare.mjs 负责锁、工作树、ITERB_HOME 与子进程，side.mjs 负责在一棵树上构建 / 运行 / 剖析，
 *        这里只做“拿到两边的运行记录之后怎么判”，单元测试 test/bench-esp.test.mjs 只测这一层。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash } from 'node:crypto';

/* 芯片记号 → FQBN：样本表（bench-e7/fixtures.mjs）的引脚按 ESP32-C3 写，S3 上同样的 GPIO 编号也可用；经典 ESP32 的 GPIO6–11 接 Flash，不在这里 */
export const CHIPS = Object.freeze({ c3: 'esp32:esp32:esp32c3', s3: 'esp32:esp32:esp32s3' });
/* 缺省样本集：11-17 shim-waiti 对照用的那一组（C3 五个真实 / 合成工程，S3 空闲 + 手环） */
export const DEFAULT_FIXTURES = Object.freeze(['c3/idle', 'c3/heartband', 'c3/plant', 'c3/clock', 'c3/snake', 's3/idle', 's3/heartband']);
/* 交错轮数：取中位数至少要 3 个样本才能压掉单次的抖动 */
export const DEFAULT_ROUNDS = 3;
/* 每次运行的虚拟时长：样本表里各工程的场景都写在 0–5000 ms 上（boundaries / expect），短于 5 s 后面的断言就落空 */
export const DEFAULT_VIRTUAL_MS = 5000;
/* esp32 平台版本：样本固件按 bench-e7 测速时的平台构建，换平台会换掉 IDF 预编译库，速度与结果都不再可比 */
export const DEFAULT_PLATFORM = '3.3.11';
/* 开跑前要求的空闲物理内存：本机重型 ESP 测试与本基准都在 <tmpdir>/bench.lock 下串行，3 GB 是几条线约定的门槛（scripts/descriptor-pipeline 同值） */
export const DEFAULT_MIN_FREE_GB = 3;
/* 等锁时多久看一次锁目录：其他持锁者（shell 脚本）也是 30 s 轮询，再密只是空转 */
export const LOCK_POLL_MS = 30_000;
/* 剖析摘要里列出的函数个数 */
export const PROFILE_TOP = 10;
/* --allow 可放行的差异：serial（串口字节）、events（事件内容）、checks（断言 ok 向量）、shift（事件时间偏移超过 --max-shift-us） */
export const ALLOWABLE = Object.freeze(['serial', 'events', 'checks', 'shift']);

export function parseFixtures(list, known) {
  const out = [];
  for (const token of list) {
    const m = /^([a-z0-9]+)\/([A-Za-z0-9_-]+)$/.exec(token.trim());
    if (!m) throw new Error(`fixture "${token}" is not <chip>/<name> (e.g. c3/snake; chips: ${Object.keys(CHIPS).join(', ')})`);
    const [, chip, name] = m;
    if (!CHIPS[chip]) throw new Error(`fixture "${token}": unknown chip "${chip}" (known: ${Object.keys(CHIPS).join(', ')})`);
    if (!known.includes(name)) throw new Error(`fixture "${token}": no fixture "${name}" in scripts/bench-e7/fixtures.mjs (known: ${known.join(', ')})`);
    const id = `${chip}/${name}`;
    if (!out.some((f) => f.id === id)) out.push({ id, chip, fqbn: CHIPS[chip], name });
  }
  return out;
}

/* 剖析目标：带芯片的记号（s3/heartband）只认这一个，裸名字（snake）认本次样本集里所有同名的；必须在本次样本集里（剖析用的是已构建的产物） */
export function resolveProfiles(list, selected) {
  const out = [];
  for (const token of list) {
    const hits = token.includes('/') ? selected.filter((f) => f.id === token) : selected.filter((f) => f.name === token);
    if (!hits.length) throw new Error(`--profile "${token}" is not among the selected fixtures (${selected.map((f) => f.id).join(', ')})`);
    for (const f of hits) if (!out.includes(f)) out.push(f);
  }
  return out;
}

/* 一次运行要逐项比对的对象：events（设备事件流）、devices 的 state、checks、probes、random、串口、firmware、boot、sleep、停止原因与仿真时长 */
export const resultOf = (r, events) => ({
  events, devices: Object.fromEntries(Object.entries(r.devices ?? {}).map(([k, d]) => [k, d.state])),
  checks: r.checks ?? [], probes: r.probes ?? [], random: r.random ?? null, serial: r.serial,
  firmware: r.firmware ?? null, boot: r.boot ?? null, sleep: r.sleep ?? null, stoppedBy: r.stoppedBy ?? null, simulatedMs: r.simulatedMs,
});
const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
export const digestOf = (res) => Object.fromEntries(Object.entries(res).map(([k, v]) => [k, sha(v)]));

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/* 事件的内容与时间戳：时间戳是每一个叫 us 的字段——事件自己的 us，以及数据里带的时刻（屏上文字事件 data.us、text-shown 的 runs[].us 是字画上去的那一刻）；
 * 内容是去掉全部时间戳之后的设备、种类、数据，时间戳按遍历次序收进 times（内容相同时两边的 times 一一对应） */
function splitTimes(v, times) {
  if (Array.isArray(v)) return v.map((x) => splitTimes(x, times));
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === 'us' && typeof x === 'number') times.push(x); else out[k] = splitTimes(x, times);
  }
  return out;
}
const partsOf = (e) => {
  const times = [e.us ?? 0];
  const content = JSON.stringify({ device: e.device ?? null, kind: e.kind, data: splitTimes(e.data ?? null, times) });
  return { content, times };
};

/* 逐条比：条数与每条内容都相同才算内容相同，此时再看时间戳——全同为 identical，否则给最大偏移；内容不同时给第一条不同的序号 */
export function compareEvents(a, b) {
  const counts = [a.length, b.length];
  const n = Math.min(a.length, b.length);
  let maxShiftUs = 0;
  for (let i = 0; i < n; i++) {
    const pa = partsOf(a[i]); const pb = partsOf(b[i]);
    if (pa.content !== pb.content) return { identical: false, sameContent: false, maxShiftUs: null, counts, firstDiff: i };
    for (let k = 0; k < pa.times.length; k++) maxShiftUs = Math.max(maxShiftUs, Math.abs(pa.times[k] - pb.times[k]));
  }
  if (a.length !== b.length) return { identical: false, sameContent: false, maxShiftUs: null, counts, firstDiff: n };
  return { identical: maxShiftUs === 0, sameContent: true, maxShiftUs, counts, firstDiff: null };
}

/* 串口第一处不同的行号（0 起），相同为 null */
export function firstDiffLine(a, b) {
  if (a === b) return null;
  const la = String(a ?? '').split('\n'); const lb = String(b ?? '').split('\n');
  for (let i = 0; i < Math.max(la.length, lb.length); i++) if (la[i] !== lb[i]) return i;
  return null;
}

/* 主机截止被越过：引擎（src/sim/engines/espemu.mjs 的 advanced()）把它报成 SIM_UNSUPPORTED、details.gap 'deadline-overshoot' 并结束运行，
 * 所以每次运行最多一次；这里只认引擎自己的判定，不另外数周期 */
export const overshootOf = (error) => error?.gap === 'deadline-overshoot';

/* 一边（base 或 new）一个样本的汇总：runs 是各轮的 {wallMs, cpuMs, digest?, error?}，full 是第 1 轮的完整结果（第 1 轮出错时为 null） */
function sideSummary(side) {
  const ok = side.runs.filter((r) => !r.error);
  const first = ok[0]?.digest ? JSON.stringify(ok[0].digest) : null;
  return {
    medianWallMs: median(ok.map((r) => r.wallMs)),
    medianCpuMs: median(ok.map((r) => r.cpuMs)),
    walls: side.runs.map((r) => (r.error ? null : Math.round(r.wallMs))),
    overshoots: side.runs.filter((r) => overshootOf(r.error)).length,
    /* 越过截止之外的运行错误（越过截止单独计数） */
    errors: side.runs.filter((r) => r.error && !overshootOf(r.error)).map((r) => `${r.error.code ?? 'Error'}: ${r.error.message}`),
    /* 同一棵树各轮结果逐项相同（模拟是确定的；不同说明有随墙钟变的东西漏进了结果） */
    stable: ok.every((r) => JSON.stringify(r.digest) === first),
  };
}

/* 一个样本两边的对照。allow：放行的差异名（ALLOWABLE 的子集）；maxShiftUs：事件时间偏移上限（Infinity = 只报告不判） */
export function compareFixture(id, base, next, { allow = [], maxShiftUs = Infinity } = {}) {
  const b = sideSummary(base); const n = sideSummary(next);
  const failures = [];
  for (const [label, s] of [['base', b], ['new', n]]) {
    if (s.overshoots) failures.push(`${label}: ${s.overshoots} run(s) overshot the host deadline`);
    for (const e of s.errors) failures.push(`${label}: run failed (${e})`);
    if (!s.stable) failures.push(`${label}: results differ between rounds of the same tree`);
  }
  const row = { fixture: id, base: b, new: n, speedup: b.medianWallMs && n.medianWallMs ? b.medianWallMs / n.medianWallMs : null, failures };
  if (!base.full || !next.full) {
    failures.push('no complete first-round result on both sides; correctness not compared');
    return row;
  }
  const A = base.full; const B = next.full;
  row.serial = { identical: A.serial === B.serial, firstDiffLine: firstDiffLine(A.serial, B.serial), bytes: [A.serial?.length ?? 0, B.serial?.length ?? 0] };
  row.events = compareEvents(A.events, B.events);
  const oks = (r) => r.checks.map((c) => c.ok);
  row.checks = { identical: JSON.stringify(oks(A)) === JSON.stringify(oks(B)), base: oks(A), new: oks(B) };
  /* 其余字段（探针、设备状态、随机数、启动、睡眠……）只报告：时序改动会让探针在步界上读到的值合理地变化 */
  const da = digestOf(A); const db = digestOf(B);
  row.otherDiffs = Object.keys(da).filter((k) => !['serial', 'events', 'checks'].includes(k) && da[k] !== db[k]);
  if (!row.serial.identical && !allow.includes('serial')) failures.push(`serial differs from line ${row.serial.firstDiffLine} (bytes ${row.serial.bytes.join(' vs ')})`);
  if (!row.events.sameContent && !allow.includes('events')) failures.push(`event content differs at #${row.events.firstDiff} (counts ${row.events.counts.join(' vs ')})`);
  if (row.events.sameContent && row.events.maxShiftUs > maxShiftUs && !allow.includes('shift')) failures.push(`event timestamps shifted by up to ${row.events.maxShiftUs} µs (limit ${maxShiftUs} µs)`);
  if (!row.checks.identical && !allow.includes('checks')) failures.push(`check results differ (base ${row.checks.base.join('/')}, new ${row.checks.new.join('/')})`);
  return row;
}

const sec = (ms) => (ms == null ? 'n/a' : `${(ms / 1000).toFixed(2)} s`);
const tf = (xs) => xs.map((x) => (x === true ? 'T' : x === false ? 'F' : '?')).join('');
function eventsCell(e) {
  if (!e) return 'n/a';
  if (e.identical) return `yes (${e.counts[0]})`;
  if (e.sameContent) return `content yes (${e.counts[0]}), max shift ${e.maxShiftUs} µs`;
  return `NO at #${e.firstDiff} (${e.counts.join(' vs ')})`;
}

/* 结果表：每个样本一行；之后列出失败原因、只报告的字段差异与剖析摘要 */
export function renderMarkdown({ rows, meta, profiles = [] }) {
  const lines = [];
  lines.push(`ESP sim speed: base ${meta.base.label} vs new ${meta.new.label}, ${meta.rounds} round(s), ${meta.virtualMs} ms virtual`, '');
  lines.push('| fixture | base median | new median | speedup | serial identical | events identical / max shift | checks | overshoots (base/new) |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const serial = r.serial ? (r.serial.identical ? 'yes' : `NO (line ${r.serial.firstDiffLine})`) : 'n/a';
    const checks = r.checks ? (r.checks.identical ? `same ${tf(r.checks.base)}` : `NO ${tf(r.checks.base)} vs ${tf(r.checks.new)}`) : 'n/a';
    const speedup = r.speedup == null ? 'n/a' : `${r.speedup.toFixed(2)}x`;
    lines.push(`| ${r.fixture} | ${sec(r.base.medianWallMs)} | ${sec(r.new.medianWallMs)} | ${speedup} | ${serial} | ${eventsCell(r.events)} | ${checks} | ${r.base.overshoots}/${r.new.overshoots} |`);
  }
  const failed = rows.filter((r) => r.failures.length);
  lines.push('', failed.length ? 'Correctness: FAIL' : 'Correctness: all identical (or allowed)');
  for (const r of failed) for (const f of r.failures) lines.push(`- ${r.fixture}: ${f}`);
  for (const r of rows) if (r.otherDiffs?.length) lines.push(`- ${r.fixture}: also differs (reported only): ${r.otherDiffs.join(', ')}`);
  for (const p of profiles) {
    lines.push('', `Profile ${p.fixture} (PC of core 0 after each run_until batch, weighted by cycles):`, '');
    lines.push('| side | wall in run_until | idle (virtual) | top functions (virtual ms) |', '|---|---|---|---|');
    for (const side of ['base', 'new']) {
      const s = p[side];
      lines.push(`| ${side} | ${s.batchWallPct.toFixed(1)}% of ${sec(s.totalWallMs)} | ${s.idlePct.toFixed(1)}% | ${s.top.map((f) => `${f.name} ${f.virtualMs.toFixed(0)}`).join(', ')} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}
