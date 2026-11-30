/**
 * [INPUT]: 世界层（createWorld）+ 假端口，开关执行器与 LED 设备。
 * [OUTPUT]: 验证 runs（区间表：段数、每段时长、段间间隔）与 mode 'changes'（变化时刻、间隔与趋势）断言，以及它们的写法校验。
 * [POS]: sim/world 断言的单元回归；不跑固件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

function bench() {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges'], resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  return { port, advance };
}

async function run(circuit, script) {
  const b = bench(); const events = [];
  const w = createWorld({ circuit: await loadCircuit(circuit), port: b.port, onEvent: (e) => events.push(e) });
  script(b);
  return { w, events, checks: w.checks() };
}

/* 按 [电平, 持续微秒] 驱动引脚 */
const drive = (b, pin, steps) => { for (const [level, us] of steps) { b.port.driver(pin, level, null); b.advance(us); } };
const beeps = (n, onUs, gapUs) => Array.from({ length: n }, () => [[0, onUs], [1, gapUs]]).flat();
const buzzer = { id: 'bz', type: 'switch-actuator', kind: 'buzzer-active', activeLevel: 'low', minPulseUs: 0, pins: { pin: 'A' } };

test('runs judges the count, length and spacing of a beep pattern from exact edges', async () => {
  const { checks, events, w } = await run({
    devices: [buzzer],
    expect: [
      { device: 'bz', path: 'intervals', runs: { from: 0, to: 3000, count: 3, onMs: [450, 550], gapMs: [200, 300] } },
      { device: 'bz', path: 'intervals', runs: { from: 0, to: 3000, count: 2 } },
      { device: 'bz', path: 'intervals', runs: { from: 0, to: 3000, onMs: [550, 700] } },
    ],
  }, (b) => { b.port.driver('A', 1, null); b.advance(100_000); drive(b, 'A', beeps(3, 500_000, 250_000)); b.advance(1_000_000); });
  assert.deepEqual(checks.map((c) => c.ok), [true, false, false]);
  assert.deepEqual(checks[0].actual, [{ atMs: 100, ms: 500 }, { atMs: 850, ms: 500 }, { atMs: 1600, ms: 500 }]);
  assert.equal(checks[0].level, 'device');
  /* 事件按边沿发，不带区间表（事件流不随区间数增长）；结束报告里有完整区间表 */
  assert.ok(events.length > 0 && events.every((e) => !('intervals' in e.data)));
  assert.deepEqual(w.report().bz.state.intervals, checks[0].actual);
  assert.equal(w.report().bz.state.intervalsDropped, 0);
});

test('runs counts pulses shorter than the 33 ms publish window one by one', async () => {
  const { checks, events } = await run({
    devices: [buzzer],
    expect: [{ device: 'bz', path: 'intervals', runs: { count: 3, onMs: [4.9, 5.1], gapMs: [4.9, 5.1] } }],
  }, (b) => { b.port.driver('A', 1, null); b.advance(1000); drive(b, 'A', beeps(3, 5000, 5000)); b.advance(100_000); });
  assert.equal(checks[0].ok, true, JSON.stringify(checks[0].actual));
  assert.ok(events.filter((e) => e.kind === 'switch-actuator').length >= 1);
});

test('an interval still running at the check counts with its length so far', async () => {
  const { checks } = await run({
    devices: [buzzer],
    expect: [{ device: 'bz', path: 'intervals', at: 300, runs: { count: 1, onMs: [190, 210] } }],
  }, (b) => { b.port.driver('A', 1, null); b.advance(100_000); b.port.driver('A', 0, null); b.advance(400_000); });
  assert.equal(checks[0].ok, true);
  assert.deepEqual(checks[0].actual, [{ atMs: 100, ms: 200, ongoing: true }]);
});

test('changes records each change at the moment the device marks it and judges the interval trend', async () => {
  /* 每格 200、170、140、110 ms：越来越快 */
  const steps = [200_000, 170_000, 140_000, 110_000, 110_000];
  const { checks } = await run({
    devices: [{ id: 'l', type: 'led', pins: { pin: 'P' } }],
    expect: [
      { device: 'l', path: 'on', from: 0, to: 1000, mode: 'changes', changes: { trend: 'nonincreasing', intervalMs: [100, 210] } },
      { device: 'l', path: 'on', from: 0, to: 1000, mode: 'changes', changes: { trend: 'decreasing' } },
      { device: 'l', path: 'on', from: 0, to: 1000, mode: 'changes', changes: { trend: 'increasing' } },
      { device: 'l', path: 'on', from: 0, to: 1000, mode: 'changes', changes: { count: 5 } },
    ],
  }, (b) => {
    b.port.driver('P', 0, null); b.advance(10_000);
    let level = 1;
    for (const us of steps) { b.port.driver('P', level, null); level ^= 1; b.advance(us); }
    b.advance(400_000);
  });
  assert.deepEqual(checks.map((c) => c.ok), [true, true, false, true]);
  assert.deepEqual(checks[0].actual.changes, [10, 210, 380, 520, 630]);
  assert.deepEqual(checks[0].actual.intervals, [200, 170, 140, 110]);
  assert.deepEqual(checks[0].values, [true, false, true, false, true]);
});

test('mergeWithinMs folds the writes of one redraw into one change', async () => {
  const { checks } = await run({
    devices: [{ id: 'l', type: 'led', pins: { pin: 'P' } }],
    expect: [
      { device: 'l', path: 'on', from: 0, to: 1000, mode: 'changes', changes: { count: 2, intervalMs: [290, 310], mergeWithinMs: 10 } },
      { device: 'l', path: 'on', from: 0, to: 1000, mode: 'changes', changes: { count: 2 } },
    ],
  }, (b) => {
    b.port.driver('P', 0, null); b.advance(100_000);
    /* 两次“重绘”，每次 3 ms 内翻转三下 */
    for (let i = 0; i < 2; i++) { drive(b, 'P', [[1, 1000], [0, 1000], [1, 1000], [0, 297_000]]); }
    b.advance(500_000);
  });
  assert.deepEqual(checks.map((c) => c.ok), [true, false]);
  assert.deepEqual(checks[0].actual.changes, [100, 400]);
});

test('a changes window the run never finishes is unverifiable, not passed', async () => {
  const { checks } = await run({
    devices: [{ id: 'l', type: 'led', pins: { pin: 'P' } }],
    expect: [{ device: 'l', path: 'on', from: 0, to: 5000, mode: 'changes', changes: { count: [0, 100] } }],
  }, (b) => { b.advance(1_000_000); });
  assert.equal(checks[0].ok, null);
  assert.equal(checks[0].code, 'CHECK_NOT_REACHED');
});

test('runs and changes reject shapes that could never be judged', async () => {
  const devices = [buzzer];
  const bad = [
    [{ device: 'bz', path: 'on', from: 0, to: 10, mode: 'ever', changes: { count: 1 } }, /"changes" and mode "changes" go together/],
    [{ device: 'bz', path: 'on', from: 0, to: 10, mode: 'changes', equals: true }, /"changes" and mode "changes" go together/],
    [{ device: 'bz', path: 'on', from: 0, to: 10, mode: 'changes', changes: { count: 1 }, equals: true }, /cannot be combined with equals/],
    [{ device: 'bz', path: 'on', from: 0, to: 10, mode: 'changes', changes: { mergeWithinMs: 5 } }, /needs at least one of count, intervalMs, trend/],
    [{ device: 'bz', path: 'on', from: 0, to: 10, mode: 'changes', changes: { trend: 'faster' } }, /trend must be one of/],
    [{ device: 'bz', path: 'intervals', runs: { from: 10, to: 5, count: 1 } }, /runs.from must be before runs.to/],
    [{ device: 'bz', path: 'intervals', runs: { onMs: [500] } }, /onMs must be a \[min, max\] range/],
    [{ device: 'bz', path: 'intervals', runs: { count: 1.5 } }, /count must be a whole number/],
    [{ device: 'bz', path: 'intervals', runs: { from: 0 } }, /needs at least one of count, onMs, gapMs/],
    [{ device: 'bz', path: 'intervals', runs: { beeps: 3 } }, /unknown "beeps"/],
  ];
  for (const [expect, message] of bad) await assert.rejects(loadCircuit({ devices, expect: [expect] }), message, JSON.stringify(expect));
});
