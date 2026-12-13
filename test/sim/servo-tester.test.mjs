/**
 * [INPUT]: 虚拟端口、受控时钟和普通 PWM 舵机。
 * [OUTPUT]: 验证通道脉宽、并联输出、断电、回中及未知周期。
 * [POS]: 从输出边沿到端点测量的离线集成对照。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function bench(params = {}) {
  let now = 0;
  const hw = { nowUs: () => now, input() {}, boot() {}, halt() {}, idleTo() {} };
  const port = new McuPort({ engine: 'fake', hw, caps: ['gpio-out', 'gpio-in', 'edges', 'pulses'], resolve: () => null });
  port.powered = true;
  const devices = [
    { type: 'servo-tester', id: 'T', pins: { out: 'net:T1', out2: 'net:T2' }, ...params },
    ...[1, 2].map((i) => ({ type: 'servo', id: 'S' + i, pins: { signal: 'net:T' + i }, minUs: 500, maxUs: 2500 })),
  ];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port });
  return {
    send(action) { w.send({ device: 'T', ...action }); w.pump(); },
    read(id) { return w.report()[id].state; },
    advance(us = 120_000) {
      const end = now + us;
      while (port.nextDueUs() <= end) { now = port.nextDueUs(); port.fireDue(); }
      now = end;
    },
  };
}

test('tester sends actual edge pairs to both listening motors and holds center', async () => {
  const w = await bench({ frameUs: 20000 });
  for (const [pulseUs, angle] of [[500, 0], [2500, 180], [1500, 90]]) {
    w.send({ action: 'set', pulseUs }); w.advance();
    for (const servo of ['S1', 'S2']) {
      const state = w.read(servo);
      assert.equal(state.periodUs, 20000);
      assert.equal(state.pulseUs, pulseUs);
      assert.equal(state.angle, angle);
    }
  }
  w.send({ power: false }); w.advance();
  assert.equal(w.read('S1').attached, false);
  w.send({ power: true }); w.advance();
  assert.equal(w.read('S1').angle, 90);
});

test('an unknown frame does not move the shaft until supplied explicitly', async () => {
  const w = await bench();
  w.send({ action: 'set', pulseUs: 1020 }); w.advance();
  assert.equal(w.read('S1').attached, false);
  w.send({ action: 'set', frameUs: 18000 }); w.advance();
  assert.equal(w.read('S1').pulseUs, 1020);
  assert.equal(w.read('S1').periodUs, 18000);
  assert.throws(() => w.send({ action: 'set', pulseUs: 2501 }));
});

test('a narrow range tester never drives an unsupported pulse or updates mid-frame', async () => {
  const w = await bench({ frameUs: 20000, narrow: true });
  w.advance(80500);
  w.send({ action: 'set', pulseUs: 2000 });
  w.advance(2000);
  assert.equal(w.read('S1').pulseUs, 1500);
  w.advance();
  assert.equal(w.read('S1').pulseUs, 2000);
  assert.throws(() => w.send({ action: 'set', pulseUs: 2200 }));
});
