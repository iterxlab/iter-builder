/**
 * [INPUT]: 依赖 scripts/bench-esp/lib.mjs 的判定与排版函数（纯函数）。
 * [OUTPUT]: ESP 仿真速度对照命令判定层的离线回归：样本记号解析与报错、剖析目标解析、中位数、事件逐条比对（相同 / 只差时间戳给最大偏移 / 内容或条数不同给第一处）、
 *           串口第一处不同的行、一个样本的对照（加速比、越过主机截止与运行错误、同树各轮不一致、串口 / 事件 / 断言差异的失败与 --allow 放行、偏移上限）、markdown 表的列与失败清单。
 * [POS]: test 的工具层单元测试；不启动模拟器、不构建（端到端由 node scripts/bench-esp/compare.mjs 在本机跑）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FIXTURES, compareEvents, compareFixture, firstDiffLine, median, parseFixtures, renderMarkdown, resolveProfiles, resultOf, digestOf,
} from '../scripts/bench-esp/lib.mjs';

const KNOWN = ['plant', 'heartband', 'clock', 'snake', 'idle'];
const ev = (us, device, kind, data = {}) => ({ us, device, kind, data });

test('parseFixtures: chip/name tokens, defaults valid, duplicates collapsed, bad tokens explained', () => {
  const fx = parseFixtures(['c3/snake', 's3/idle', 'c3/snake'], KNOWN);
  assert.deepEqual(fx.map((f) => [f.id, f.fqbn]), [['c3/snake', 'esp32:esp32:esp32c3'], ['s3/idle', 'esp32:esp32:esp32s3']]);
  assert.equal(parseFixtures(DEFAULT_FIXTURES, KNOWN).length, DEFAULT_FIXTURES.length);
  assert.throws(() => parseFixtures(['snake'], KNOWN), /not <chip>\/<name>/);
  assert.throws(() => parseFixtures(['p4/snake'], KNOWN), /unknown chip "p4"/);
  assert.throws(() => parseFixtures(['c3/tetris'], KNOWN), /no fixture "tetris"/);
});

test('resolveProfiles: bare name matches every selected chip, chip/name exactly one, unselected rejected', () => {
  const sel = parseFixtures(['c3/idle', 's3/idle', 'c3/snake'], KNOWN);
  assert.deepEqual(resolveProfiles(['idle'], sel).map((f) => f.id), ['c3/idle', 's3/idle']);
  assert.deepEqual(resolveProfiles(['s3/idle', 'idle'], sel).map((f) => f.id), ['s3/idle', 'c3/idle']);
  assert.throws(() => resolveProfiles(['plant'], sel), /not among the selected fixtures/);
});

test('median: odd, even, empty', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
});

test('compareEvents: identical, timestamp shift only, content and count differences', () => {
  const a = [ev(0, null, 'runtime-started'), ev(33000, 'led', 'light', { on: true }), ev(90000, 'led', 'light', { on: false })];
  assert.deepEqual(compareEvents(a, a.map((e) => ({ ...e }))), { identical: true, sameContent: true, maxShiftUs: 0, counts: [3, 3], firstDiff: null });
  const shifted = a.map((e, i) => ({ ...e, us: e.us + [0, 5, -12][i] }));
  assert.deepEqual(compareEvents(a, shifted), { identical: false, sameContent: true, maxShiftUs: 12, counts: [3, 3], firstDiff: null });
  const changed = [a[0], ev(33000, 'led', 'light', { on: false }), a[2]];
  assert.equal(compareEvents(a, changed).firstDiff, 1);
  assert.equal(compareEvents(a, changed).sameContent, false);
  assert.deepEqual(compareEvents(a, a.slice(0, 2)), { identical: false, sameContent: false, maxShiftUs: null, counts: [3, 2], firstDiff: 2 });
});

test('compareEvents: instants carried inside the data (text us, text-shown runs[].us) are timestamps, not content', () => {
  const text = (us, at) => ev(us, null, 'text', { text: 'SNAKE', x: 19, us: at });
  const shown = (us, at) => ev(us, null, 'text-shown', { runs: [{ text: 'SNAKE', us: at }], text: 'SNAKE' });
  const a = [text(45000, 44800), shown(69125, 44800)];
  const b = [text(44975, 44775), shown(69125, 44850)];
  assert.deepEqual(compareEvents(a, b), { identical: false, sameContent: true, maxShiftUs: 50, counts: [2, 2], firstDiff: null });
  const otherText = [text(45000, 44800), ev(69125, null, 'text-shown', { runs: [{ text: 'SNAKF', us: 44800 }], text: 'SNAKF' })];
  assert.equal(compareEvents(a, otherText).firstDiff, 1);
  /* 数据里叫 us 但不是数的字段仍是内容 */
  assert.equal(compareEvents([ev(0, 'x', 'k', { us: 'a' })], [ev(0, 'x', 'k', { us: 'b' })]).firstDiff, 0);
});

test('firstDiffLine: same serial is null, otherwise the first differing line', () => {
  assert.equal(firstDiffLine('a\nb\n', 'a\nb\n'), null);
  assert.equal(firstDiffLine('a\nb\nc', 'a\nX\nc'), 1);
  assert.equal(firstDiffLine('a\nb', 'a\nb\nc'), 2);
});

/* 一次运行的记录：wallMs 与第 1 轮的完整结果（serial、events、checks） */
const full = ({ serial = 'boot\nok\n', events = [ev(0, null, 'runtime-started'), ev(2000, 'led', 'light', { on: true })], oks = [true, true] } = {}) =>
  resultOf({ serial, checks: oks.map((ok) => ({ ok })), simulatedMs: 5000 }, events);
const sideOf = (walls, res = full(), extra = []) => ({
  runs: [...walls.map((wallMs) => ({ wallMs, cpuMs: wallMs, digest: digestOf(res) })), ...extra],
  full: res,
});

test('compareFixture: identical results pass and give speedup = base median / new median', () => {
  const row = compareFixture('c3/idle', sideOf([2000, 2100, 1900]), sideOf([1000, 1100, 900]));
  assert.equal(row.base.medianWallMs, 2000);
  assert.equal(row.new.medianWallMs, 1000);
  assert.equal(row.speedup, 2);
  assert.equal(row.serial.identical, true);
  assert.equal(row.events.identical, true);
  assert.equal(row.checks.identical, true);
  assert.deepEqual(row.failures, []);
});

test('compareFixture: serial, events and checks differences fail unless allowed', () => {
  const other = full({ serial: 'boot\nXX\n', events: [ev(0, null, 'runtime-started')], oks: [true, false] });
  const row = compareFixture('c3/snake', sideOf([10]), sideOf([5], other));
  assert.equal(row.failures.length, 3);
  assert.match(row.failures.join('\n'), /serial differs from line 1/);
  assert.match(row.failures.join('\n'), /event content differs at #1 \(counts 2 vs 1\)/);
  assert.match(row.failures.join('\n'), /check results differ \(base true\/true, new true\/false\)/);
  assert.deepEqual(compareFixture('c3/snake', sideOf([10]), sideOf([5], other), { allow: ['serial', 'events', 'checks'] }).failures, []);
});

test('compareFixture: timestamp shift is reported, and only fails above --max-shift-us', () => {
  const shifted = full({ events: [ev(0, null, 'runtime-started'), ev(2040, 'led', 'light', { on: true })] });
  const row = compareFixture('c3/plant', sideOf([10]), sideOf([5], shifted));
  assert.equal(row.events.maxShiftUs, 40);
  assert.deepEqual(row.failures, []);
  assert.match(compareFixture('c3/plant', sideOf([10]), sideOf([5], shifted), { maxShiftUs: 10 }).failures[0], /shifted by up to 40 µs \(limit 10 µs\)/);
  assert.deepEqual(compareFixture('c3/plant', sideOf([10]), sideOf([5], shifted), { maxShiftUs: 10, allow: ['shift'] }).failures, []);
});

test('compareFixture: overshoots, run errors and round-to-round instability always fail', () => {
  const overshoot = { wallMs: 1, error: { code: 'SIM_UNSUPPORTED', message: 'past the host deadline', gap: 'deadline-overshoot' } };
  const broken = { wallMs: 1, error: { code: 'SIM_ENGINE_BROKEN', message: 'did not advance', gap: null } };
  const row = compareFixture('s3/idle', sideOf([10, 11]), sideOf([5], full(), [overshoot, broken]));
  assert.equal(row.new.overshoots, 1);
  assert.equal(row.new.medianWallMs, 5);
  assert.deepEqual(row.failures, ['new: 1 run(s) overshot the host deadline', 'new: run failed (SIM_ENGINE_BROKEN: did not advance)']);
  const unstable = sideOf([10, 11]);
  unstable.runs[1].digest = digestOf(full({ serial: 'other' }));
  assert.deepEqual(compareFixture('s3/idle', unstable, sideOf([5, 6]), { allow: ['serial'] }).failures, ['base: results differ between rounds of the same tree']);
  const noFull = compareFixture('s3/idle', { runs: [broken], full: null }, sideOf([5]));
  assert.match(noFull.failures.at(-1), /correctness not compared/);
  assert.equal(noFull.speedup, null);
});

test('renderMarkdown: one row per fixture with every column, then the failure list and profiles', () => {
  const ok = compareFixture('c3/idle', sideOf([2000]), sideOf([1000]));
  const bad = compareFixture('c3/snake', sideOf([10000]), sideOf([9000], full({ serial: 'x' })));
  const md = renderMarkdown({
    rows: [ok, bad], meta: { base: { label: '40fa65e' }, new: { label: '5a14109' }, rounds: 1, virtualMs: 5000 },
    profiles: [{ fixture: 'c3/snake', base: { totalWallMs: 9000, batchWallPct: 90, idlePct: 7.5, top: [{ name: 'loop', virtualMs: 100 }] }, new: { totalWallMs: 8000, batchWallPct: 88, idlePct: 9, top: [{ name: 'loop', virtualMs: 90 }] } }],
  });
  const lines = md.split('\n');
  assert.ok(lines.includes('| fixture | base median | new median | speedup | serial identical | events identical / max shift | checks | overshoots (base/new) |'));
  assert.ok(lines.includes('| c3/idle | 2.00 s | 1.00 s | 2.00x | yes | yes (2) | same TT | 0/0 |'));
  assert.ok(lines.includes('| c3/snake | 10.00 s | 9.00 s | 1.11x | NO (line 0) | yes (2) | same TT | 0/0 |'));
  assert.ok(lines.includes('Correctness: FAIL'));
  assert.ok(lines.some((l) => l.startsWith('- c3/snake: serial differs')));
  assert.ok(lines.includes('| new | 88.0% of 8.00 s | 9.0% | loop 90 |'));
});
