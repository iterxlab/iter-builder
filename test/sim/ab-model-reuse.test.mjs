/**
 * [INPUT]: Real device world, manual MCU clock; no firmware or toolchain.
 * [OUTPUT]: Regression coverage for keypad contact topology reuse and H-bridge truth-table matching.
 * [POS]: test/sim; connectivity must follow scan drivers and contact/power changes (held keys survive a power cycle and are re-solved at power-on); output edges retain their ideal times.
 * [PROTOCOL]: Update this header when changing the file, then check AGENTS.md.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(device) {
  let now = 0;
  const port = new McuPort({ engine: 'manual', caps: ['gpio-in', 'gpio-out', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => now, input: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [device] }), port, onEvent: () => {} });
  return { port, w, at: (us) => { now = us; }, send: (action) => { w.send({ device: device.id, ...action }); w.pump(); } };
}

test('keypad reused contact nets follow fresh MCU scans and splits, including a ghost path and keys held through a power cycle', async () => {
  const b = await world({ id: 'k', type: 'keypad', keys: ['12', '34'], pins: { r1: 'R1', r2: 'R2', c1: 'C1', c2: 'C2' } });
  for (const pin of ['R2', 'C1', 'C2']) b.port.driver(pin, null, 1);
  b.port.driver('R1', 0, null);
  const columns = () => ['C1', 'C2'].map((pin) => b.port.level(pin));
  b.send({ action: 'press', key: '1' });
  assert.deepEqual(columns(), [0, 1]);
  b.send({ action: 'press', key: '2' });
  b.send({ action: 'press', key: '3' });
  assert.deepEqual(columns(), [0, 0]);
  assert.equal(b.port.level('R2'), 0, 'three contacts connect the unpressed fourth corner');
  b.port.driver('R1', 1, null);
  assert.deepEqual(columns(), [1, 1], 'only topology may be reused; drive facts must be read on each scan');
  b.port.driver('R1', 0, null);
  assert.deepEqual(columns(), [0, 0]);
  b.send({ action: 'release', key: '1' });
  assert.deepEqual(columns(), [1, 0], 'releasing a bridge contact splits the conductive net');
  b.send({ action: 'press', key: '4' });
  assert.deepEqual(columns(), [0, 0]);
  b.send({ power: false }); b.send({ power: true });
  assert.deepEqual(b.w.report().k.state.pressed, ['2', '3', '4'], 'keys are mechanical: a power cycle does not release them (HOST_CONTRACT §12)');
  assert.deepEqual(columns(), [0, 0], 'power-on re-solves the held keys against the current scan drive');
  b.send({ action: 'release' });
  assert.deepEqual(columns(), [1, 1], 'releasing every key drops all cached connections');
  b.send({ action: 'press', key: '3' });
  assert.deepEqual(columns(), [1, 1]);
});

test('H-bridge evaluation preserves both channels and exact PWM/standby output edge times', async () => {
  const b = await world({ id: 'h', type: 'h-bridge', chip: 'tb6612fng', pins: {
    ain1: 'A1', ain2: 'A2', pwma: 'PA', bin1: 'B1', bin2: 'B2', pwmb: 'PB', stby: 'S', ao1: 'net:AO1', ao2: 'net:AO2', bo1: 'net:BO1', bo2: 'net:BO2',
  } });
  const edges = [];
  for (const name of ['AO1', 'AO2', 'BO1', 'BO2']) b.port.onPin('net:' + name, (level, us) => edges.push([name, level, us]));
  const set = (pin, level, us) => { b.at(us); b.port.driver(pin, level, null); };
  set('A1', 1, 10); set('B2', 1, 20); set('S', 1, 30);
  set('PA', 1, 125.25); set('PB', 1, 140.5); set('PA', 0, 375.25); set('S', 0, 400.75);
  assert.deepEqual(edges, [
    ['AO1', 0, 30], ['AO2', 0, 30], ['BO1', 0, 30], ['BO2', 0, 30],
    ['AO1', 1, 125.25], ['BO2', 1, 140.5], ['AO1', 0, 375.25],
    ['AO1', null, 400.75], ['AO2', null, 400.75], ['BO1', null, 400.75], ['BO2', null, 400.75],
  ]);
  assert.deepEqual(b.w.report().h.state, { a: { direction: 'coast', dutyPct: 0, frequencyHz: 0 }, b: { direction: 'coast', dutyPct: 0, frequencyHz: 0 } });
});

test('keypad cached nets recompute scan conflicts and count a fresh short after a settled release', async () => {
  const b = await world({ id: 'k', type: 'keypad', keys: ['12'], pins: { r1: 'R', c1: 'C1', c2: 'C2' } });
  b.port.driver('R', 0, null); b.port.driver('C1', 1, null); b.port.driver('C2', null, 1);
  b.send({ action: 'press', key: '1' }); b.port.fireDue();
  assert.equal(b.w.report().k.state.shorts, 1);
  b.send({ action: 'press', key: '2' }); b.port.fireDue();
  assert.equal(b.w.report().k.state.shorts, 1, 'extending an existing short does not create another incident');
  b.port.driver('C1', 0, null); b.port.fireDue();
  assert.deepEqual(b.w.report().k.state.shorted, []);
  assert.equal(b.port.level('C2'), 0);
  b.port.driver('C1', 1, null); b.port.fireDue();
  assert.equal(b.w.report().k.state.shorts, 2, 'fresh MCU drive facts recreate a short without changing contacts');
  b.send({ action: 'release' }); b.port.fireDue();
  assert.deepEqual(b.w.report().k.state.shorted, []);
  assert.equal(b.port.level('C2'), 1, 'empty matrix removes its propagated drive');
  b.send({ action: 'press', key: '2' }); b.port.fireDue();
  assert.equal(b.port.level('C2'), 0);
  assert.equal(b.w.report().k.state.shorts, 2);
});
