/**
 * [INPUT]: 真实 button、McuPort 与设备世界；手动推进固件时钟。
 * [OUTPUT]: 最短脉冲按固件时间计算，长按不提前释放；精确场景默认不延长，重按撤销旧释放，掉电不撤销（手照样到点松开，上电时触点按 pressed 重新接上）。
 * [POS]: test/sim 的按钮交互时钟回归，不需要工具链或网络。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function buttonWorld() {
  let us = 0;
  const events = [];
  const port = new McuPort({ engine: 'clock-test', caps: ['gpio-in'], resolve: (pin) => pin,
    hw: { nowUs: () => us, input() {}, boot() {}, halt() {}, idleTo() {} } });
  port.powered = true;
  const world = createWorld({ circuit: await loadCircuit({
    devices: [{ id: 'key', type: 'button', pins: { pin: 'D1' }, pull: 'up' }],
  }), port, onEvent: (event) => events.push(event) });
  return {
    port, world, events,
    state: () => world.report().key.state,
    action(action, args = {}) { world.send({ device: 'key', action, ...args }); world.pump(); },
    advance(delta) {
      const end = us + delta;
      while (port.nextDueUs() <= end) { us = port.nextDueUs(); port.fireDue(); }
      us = end;
    },
  };
}

test('a same-cycle live click remains down for the requested firmware time', async () => {
  const b = await buttonWorld();
  b.action('press');
  b.action('release', { minimumMs: 80 });
  assert.equal(b.state().pressed, true);
  b.advance(79_999);
  assert.equal(b.port.level('D1'), 0);
  b.advance(1);
  assert.equal(b.state().pressed, false);
  assert.equal(b.port.level('D1'), 1);
  assert.deepEqual(b.events.filter((e) => ['press', 'release'].includes(e.kind)).map((e) => [e.kind, e.us]), [['press', 0], ['release', 80_000]]);
});

test('a real long hold stays down until release without an extra minimum delay', async () => {
  const b = await buttonWorld();
  b.action('press'); b.advance(2_000_000);
  assert.equal(b.state().pressed, true);
  b.action('release', { minimumMs: 80 });
  assert.equal(b.state().pressed, false);
  assert.equal(b.events.at(-1).us, 2_000_000);
});

test('the minimum counts from the press instead of adding a full delay after release', async () => {
  const b = await buttonWorld();
  b.action('press'); b.advance(35_000); b.action('release', { minimumMs: 80 });
  b.advance(44_999);
  assert.equal(b.state().pressed, true);
  b.advance(1);
  assert.equal(b.state().pressed, false);
  assert.equal(b.events.at(-1).us, 80_000);
});

test('a new press cancels a pending minimum release without a second edge', async () => {
  const b = await buttonWorld();
  b.action('press'); b.action('release', { minimumMs: 80 }); b.advance(20_000);
  b.action('press'); b.advance(100_000);
  assert.equal(b.state().pressed, true);
  assert.equal(b.state().presses, 1);
  b.action('release', { minimumMs: 80 });
  assert.equal(b.state().pressed, false);
});

test('a pending minimum release survives a power cycle (the hand still lets go); a new press after boot cancels it', async () => {
  const b = await buttonWorld();
  b.action('press'); b.action('release', { minimumMs: 80 }); b.advance(20_000);
  b.world.setPower(false); b.world.setPower(true);
  assert.equal(b.state().pressed, true, 'a power cycle does not release a held button');
  assert.equal(b.port.level('D1'), 0, 'power-on reconnects the held contact');
  b.advance(60_000);
  assert.equal(b.state().pressed, false, 'the pending release still happens at 80 ms');
  assert.equal(b.port.level('D1'), 1);
  b.action('press'); b.action('release', { minimumMs: 80 }); b.advance(20_000);
  b.world.setPower(false); b.world.setPower(true); b.action('press'); b.advance(100_000);
  assert.equal(b.state().pressed, true, 'a new press cancels the pending release');
  assert.equal(b.state().presses, 2);
  b.action('release');
  assert.equal(b.state().pressed, false);
});

test('controlled short releases and explicit holds retain their exact duration', async () => {
  const b = await buttonWorld();
  b.action('press'); b.advance(5_000); b.action('release');
  assert.equal(b.state().pressed, false);
  assert.equal(b.events.at(-1).us, 5_000);
  b.action('hold', { ms: 10 }); b.advance(9_999);
  assert.equal(b.state().pressed, true);
  b.advance(1);
  assert.equal(b.state().pressed, false);
});
