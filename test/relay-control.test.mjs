/**
 * [INPUT]: 使用供方 A0 指令、FC-32 和 YL-21 延时时序。
 * [OUTPUT]: 校验逐路校验和、查询范围及断电清除定时器。
 * [POS]: 独立触点控制回归，串口仅覆盖应用帧。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { serialContactBank, powerTimerRelay } from '../src/sim/devices/output/relay-control.mjs';

function timer(model) {
  let now = 0,
    pending;
  const device = powerTimerRelay.create({
    params: { model },
    mark() {},
    nowUs: () => now,
    at(us, cb) {
      pending = { us, cb };
      return () => {
        pending = null;
      };
    },
  });
  return {
    ...device,
    advance(ms) {
      now += ms * 1000;
      if (pending && pending.us <= now) {
        const task = pending;
        pending = null;
        task.cb();
      }
    },
  };
}
test('A0 serial frames latch independent channels, reject unknown commands and only query supported banks', () => {
  const relay = serialContactBank.create({ params: { channels: 8, query: true }, mark() {} });
  const send = (frame) => {
    relay.actions.set({ frame });
    return relay.state();
  };
  assert.equal(send('A0 08 01 A9').mask, 128);
  assert.equal(send('a00101a2').mask, 129);
  for (const bad of ['A00100A0', 'A00102A3', 'A00001A1', 'A00901AA']) {
    assert.equal(send(bad).accepted, false);
    assert.equal(relay.state().mask, 129);
  }
  assert.equal(send('ff').reply, '01 00 00 00 00 00 00 01');
  assert.equal(send('A0 08 00 A8').mask, 1);
  relay.power(false);
  assert.equal(send('A0 01 01 A2').mask, 0);
  const single = serialContactBank.create({ params: { channels: 1 }, mark() {} });
  single.actions.set({ frame: 'FF' });
  assert.equal(single.state().accepted, false);
});
test('FC-32 jumper selection changes startup and timeout, power cut cancels a pending edge', () => {
  const t = timer('fc32');
  t.actions.set({ delayMs: 150 });
  assert.equal(t.state().configured, false);
  t.actions.set({ jumper: 'S6' });
  assert.equal(t.state().on, true);
  t.advance(149);
  assert.equal(t.state().on, true);
  t.advance(1);
  assert.equal(t.state().on, false);
  t.actions.set({ jumper: 'S7' });
  assert.equal(t.state().on, false);
  t.advance(100);
  t.power(false);
  t.advance(60);
  assert.equal(t.state().on, false);
  t.power(true);
  t.advance(150);
  assert.equal(t.state().on, true);
  t.actions.set({ delayMs: 129 });
  assert.equal(t.state().configured, false);
});
test('YL-21 waits for an explicit 0–10 s delay and has no jumper', () => {
  const t = timer('yl21');
  assert.equal(t.state().configured, false);
  t.actions.set({ delayMs: 10000 });
  t.advance(9999);
  assert.equal(t.state().on, false);
  t.advance(1);
  assert.equal(t.state().on, true);
  t.actions.set({ delayMs: 10001 });
  assert.equal(t.state().configured, false);
  t.actions.set({ delayMs: 0 });
  assert.equal(t.state().on, true);
  t.actions.set({ jumper: 'S6' });
  assert.equal(t.state().configured, false);
});
test('94726 limits validation to the common part of both supplier timing ranges', () => {
  const t = timer('delayOn');
  t.actions.set({ delayMs: 999 });
  assert.equal(t.state().configured, false);
  t.actions.set({ delayMs: 1000 });
  assert.equal(t.state().configured, true);
  t.advance(999);
  assert.equal(t.state().on, false);
  assert.equal(t.state().delayPending, true);
  t.advance(1);
  assert.equal(t.state().on, true);
  assert.equal(t.state().delayPending, false);
});
