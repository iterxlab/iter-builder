/** [POS]: Offline fail-fast contract: original checkpoints, prefix probes and cancellation. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort, runPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function run({ expect, stopOnFailure = true, signal, unsupported = false, onStop, before }) {
  let us = 0;
  let stepCalls = 0;
  const sent = [];
  const hw = { nowUs: () => us, input() {}, boot() {}, halt() {}, idleTo(t) { us = t; }, console(bytes) { sent.push(bytes.toString()); } };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-in', 'gpio-out'], resolve: (n) => n, hw });
  const circuit = await loadCircuit({ devices: unsupported ? [{ id: 'screen', type: 'ssd1306', pins: { sda: 'SDA', scl: 'SCL' } }] : [], stopOnFailure,
    expect, probes: [{ pin: 'P', path: 'level', at: 10 }, { pin: 'P', path: 'level', at: 30 }],
    stimuli: [{ at: 10, console: 'same' }, { at: 20, console: 'later' }] });
  const world = createWorld({ circuit, port, unsupported: 'report', onStop });
  port.powerOn(); port.driver('P', 0, null);
  const stopped = await runPort({ port, durationUs: 40_000, signal, before: () => { world.pump(); before?.(port); }, step(t) { stepCalls++; us = t; } });
  return { us, stepCalls, sent, stopped, checks: world.checks(), probes: world.probes() };
}

test('a time-zero mismatch does not execute a firmware step', async () => {
  const result = await run({ expect: [{ pin: 'P', path: 'level', at: 0, equals: 1 }] });
  assert.equal(result.us, 0);
  assert.equal(result.stepCalls, 0);
  assert.deepEqual(result.stopped, { stoppedBy: 'check-failed', stoppedAtUs: 0 });
});

test('a synchronous stop or cancellation from before never advances firmware', async () => {
  const stopped = await run({ expect: [], before: (port) => port.stop('check-failed') });
  assert.equal(stopped.us, 0);
  assert.equal(stopped.stepCalls, 0);
  const ac = new AbortController();
  const cancelled = await run({ expect: [], signal: ac.signal, before: () => ac.abort('user-cancelled') });
  assert.equal(cancelled.us, 0);
  assert.equal(cancelled.stepCalls, 0);
  assert.equal(cancelled.stopped, undefined);
  assert.equal(ac.signal.reason, 'user-cancelled');
});

test('point mismatch stops before same-time input, preserves all same-time probes', async () => {
  const result = await run({ expect: [{ pin: 'P', path: 'level', at: 10, equals: 1 }] });
  assert.equal(result.us, 10_000);
  assert.deepEqual(result.sent, []);
  assert.deepEqual(result.stopped, { stoppedBy: 'check-failed', stoppedAtUs: 10_000 });
  assert.equal(result.checks[0].ok, false);
  assert.deepEqual(result.probes.map((p) => [p.complete, p.values.length]), [[true, 1], [false, 0]]);
});

test('passing checkpoints and opt-out run for the entire requested duration', async () => {
  for (const options of [{ expect: [{ pin: 'P', path: 'level', at: 10, equals: 0 }] }, { stopOnFailure: false, expect: [{ pin: 'P', path: 'level', at: 10, equals: 1 }] }, { expect: [{ pin: 'P', path: 'level', at: 10, equals: 1, stopOnFailure: false }] }]) {
    const result = await run(options);
    assert.equal(result.us, 40_000);
    assert.deepEqual(result.sent, ['same', 'later']);
  }
});

test('generic operators use the same checkpoint and notify the session without throwing', async () => {
  for (const operator of [{ near: [1, 0.1] }, { matches: '^1$' }]) {
    const reasons = [];
    const result = await run({ expect: [{ pin: 'P', path: 'level', at: 10, ...operator }], onStop: (reason) => reasons.push(reason) });
    assert.equal(result.us, 10_000);
    assert.deepEqual(reasons, ['check-failed']);
    assert.equal(result.probes[0].complete, true);
  }
});

test('always retains its first violation but stops at the window boundary with probes', async () => {
  const result = await run({ expect: [{ pin: 'P', path: 'level', from: 0, to: 10, mode: 'always', equals: 1 }] });
  assert.equal(result.us, 10_000);
  assert.equal(result.checks[0].firstAt, 0);
  assert.equal(result.probes[0].complete, true);
  assert.deepEqual(result.sent, []);
});

test('ever is undecided until its window end and unavailable targets never stop', async () => {
  const missed = await run({ expect: [{ pin: 'P', path: 'level', from: 0, to: 10, mode: 'ever', equals: 1 }] });
  assert.equal(missed.us, 10_000);
  assert.equal(missed.checks[0].ok, false);
  const unavailable = await run({ unsupported: true, expect: [{ device: 'screen', path: 'on', at: 10, equals: true }] });
  assert.equal(unavailable.us, 40_000);
  assert.equal(unavailable.checks[0].ok, null);
});

test('external cancellation keeps its identity and is not reported as a failed checkpoint', async () => {
  const abort = new AbortController(); abort.abort('cancelled-by-user');
  const result = await run({ signal: abort.signal, expect: [{ pin: 'P', path: 'level', at: 10, equals: 1 }] });
  assert.equal(result.us, 0);
  assert.equal(result.stopped, undefined);
  assert.equal(abort.signal.reason, 'cancelled-by-user');
  assert.equal(result.checks[0].ok, null);
});
