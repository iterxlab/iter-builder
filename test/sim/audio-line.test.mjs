/**
 * [INPUT]: 标准 McuPort、loadCircuit、createWorld 与受控虚拟时钟。
 * [OUTPUT]: 核对音频线的直流消除、差分共模、等阻混音、门控、静音和错误接线。
 * [POS]: 只验证逻辑电平合成的归一化信号，不声明放大器物理增益。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function setup(params = {}, pins = { pin: 'P' }) {
  let now = 0;
  const hw = { nowUs: () => now, input() {} };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'pulses'], resolve: p => p, hw });
  port.powered = true;
  const circuit = await loadCircuit({ devices: [{ type: 'audio-line', id: 'line', ...params, pins }] });
  const world = createWorld({ circuit, port });
  const advance = duration => {
    const end = now + duration;
    while (port.nextDueUs() <= end) { now = port.nextDueUs(); port.fireDue(); }
    now = end;
  };
  const drive = (pin, value) => port.driver(pin, value, null);
  function cycle(other) {
    for (let i = 0; i < 40; i++) {
      drive('P', i % 2);
      if (other) drive('N', other(i % 2));
      advance(500);
    }
    return world.report().line.state;
  }
  return { advance, drive, cycle, read: () => world.report().line.state };
}

test('audio-line integrates a 1 kHz square and rejects a constant bias', async () => {
  const a = await setup();
  assert.equal(a.read().defined, false);
  assert.equal(a.cycle().signalRms, 0.5);
  assert.equal(a.read().active, true);
  a.advance(20_000);
  assert.equal(a.read().signalRms, 0);
  assert.equal(a.read().active, false);
  a.drive('P', null);
  assert.equal(a.read().defined, false);
});
test('audio-line integrates actual durations without quantizing duty or counting reads', async () => {
  const a = await setup();
  a.drive('P', 1);
  a.advance(5_000);
  a.drive('P', 0);
  a.advance(15_000);
  assert.ok(Math.abs(a.read().signalRms - Math.sqrt(3) / 4) < 1e-6);
  assert.deepEqual(a.read(), a.read());
});
test('audio-line differential rejects common mode, equal-resistor summing rejects opposite phase', async () => {
  const pins = { pin: 'P', second: 'N' };
  const d = await setup({ mode: 'difference' }, pins);
  assert.equal(d.cycle(x => x).signalRms, 0);
  assert.equal(d.cycle(x => 1 - x).signalRms, 1);
  const m = await setup({ mode: 'mix' }, pins);
  assert.equal(m.cycle(x => 1 - x).signalRms, 0);
  assert.equal(m.cycle(x => x).signalRms, 0.5);
});
test('audio-line suppresses unknown, grounded and released enable without inferring an internal pull', async () => {
  const a = await setup({ gate: 'high' }, { pin: 'P', enable: 'EN' });
  assert.equal(a.cycle().defined, false);
  a.drive('EN', 0);
  assert.equal(a.cycle().signalRms, 0);
  a.drive('EN', 1);
  assert.equal(a.cycle().signalRms, 0.5);
  a.drive('EN', null);
  assert.equal(a.read().active, false);
  assert.equal(a.read().defined, false);
});
test('audio-line rejects missing, duplicate or extraneous input roles', async () => {
  for (const [config, pins] of [
    [{ mode: 'difference' }, { pin: 'P' }],
    [{ gate: 'low' }, { pin: 'P' }],
    [{}, { pin: 'P', enable: 'EN' }],
    [{ mode: 'difference' }, { pin: 'P', second: 'P' }],
  ]) await assert.rejects(setup(config, pins), { code: 'SIM_CIRCUIT_INVALID' });
});
