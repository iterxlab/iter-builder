/**
 * [INPUT]: 设备世界、手动端口时钟与两端直流电机。
 * [OUTPUT]: 正反转、分段占空、断电、无负载和错误输入的离线测试。
 * [POS]: 检查旋钮/按键输出进入真实电机模型，不触碰实体电源。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function manual(type = 'manual-dc-driver', reverse = false, loaded = true) {
  let now = 0;
  const hw = { nowUs: () => now, input() {}, boot() {}, halt() {}, idleTo() {} };
  const port = new McuPort({ engine: 'fake', hw, caps: ['gpio-out', 'gpio-in', 'edges', 'pulses'], resolve: () => null });
  port.powered = true;
  const [a, b] = ['net:A1', 'net:A2'];
  const devices = [{ id: 'D', type, pins: loaded ? { out1: a, out2: b } : {} }];
  if (loaded) devices.push({ id: 'M', type: 'dc-motor', noLoadRpm: 200, pins: { m1: reverse ? b : a, m2: reverse ? a : b } });
  const w = createWorld({ circuit: await loadCircuit({ devices }), port });
  return {
    send(command) { w.send({ device: 'D', ...command }); w.pump(); },
    state(id) { return w.report()[id].state; },
    advance(us = 1_000_000) {
      const end = now + us;
      while (port.nextDueUs() <= end) { now = port.nextDueUs(); port.fireDue(); }
      now = end;
    },
    level() { return [port.level(a), port.level(b)]; },
  };
}

test('duty commands reach the coupled motor and changing duty cancels stale edges', async () => {
  const w = await manual();
  assert.equal(w.state('M').rpm, 0);
  for (const dutyPct of [25, 75, 100, 0]) {
    w.send({ action: 'set', dutyPct });
    const prior = w.state('M').rpm;
    w.advance();
    assert.equal(w.state('D').a.dutyPct, dutyPct);
    const expected = dutyPct === 0 ? prior * Math.exp(-1000 / 240) : dutyPct * 2;
    assert.ok(Math.abs(w.state('M').rpm - expected) < 1, String(w.state('M').rpm));
  }
  assert.ok(w.state('M').revolutions > 6);
  assert.throws(() => w.send({ action: 'set', dutyPct: -1 }));
  assert.throws(() => w.send({ action: 'set', dutyPct: 101 }));
  assert.throws(() => w.send({ action: 'set', command: 1 }));
});

test('a direction button sets one reversible channel, motor orientation follows wiring', async () => {
  for (const reverse of [true, false]) {
    const w = await manual('manual-dc-reverser', reverse);
    for (const command of [1, -1, 0]) {
      w.send({ action: 'set', command });
      const prior = w.state('M').rpm;
      w.advance();
      const expected = command === 0 ? prior * Math.exp(-1000 / 240) : command * (reverse ? -200 : 200);
      assert.ok(Math.abs(w.state('M').rpm - expected) < 1);
      assert.equal(w.state('D').a.direction, command === 1 ? 'forward' : command === -1 ? 'reverse' : 'coast');
    }
    assert.throws(() => w.send({ action: 'set', command: 0.5 }));
  }
});

test('no output when power falls, no timer resurrection and no latent restart', async () => {
  const w = await manual();
  w.send({ action: 'set', dutyPct: 70 });
  w.advance(250_321);
  w.send({ power: false });
  w.advance(2_000_000);
  assert.deepEqual(w.level(), [null, null]);
  assert.equal(w.state('D').a.dutyPct, 0);
  w.send({ power: true });
  w.advance();
  assert.deepEqual(w.level(), [null, null]);
  assert.ok(Math.abs(w.state('M').rpm) < 0.1);
});

test('unloaded driver accepts a command without claiming a measured motor speed', async () => {
  const w = await manual('manual-dc-driver', false, false);
  w.send({ action: 'set', dutyPct: 40 });
  assert.equal(w.state('D').a.dutyPct, 40);
  assert.equal(w.state('D').rpm, undefined);
});
