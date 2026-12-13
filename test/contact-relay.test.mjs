/**
 * [INPUT]: 阈值继电器设备与行为场景输入。
 * [OUTPUT]: 闭合、悬空、掉电、迟滞和实际接点电平的负例与回归。
 * [POS]: 无硬件的独立设备行为测试，不模拟负载电流。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contactRelay, limitRelay, keyLatchRelay } from '../src/sim/devices/output/contact-relay.mjs';

function rig(def, params, wired = ['no', 'nc']) {
  const pins = {};
  const values = Object.fromEntries(Object.entries(def.params).map(([k, v]) => [k, v.default]));
  const device = def.create({
    params: { ...values, ...params },
    mark() {},
    has: (p) => wired.includes(p),
    drive: (p, v) => {
      pins[p] = v;
    },
    nowUs: () => 0,
  });
  return { device, pins, set: device.actions.set };
}

test('SPDT keeps open contacts floating and never creates a voltage', () => {
  const { device, pins, set } = rig(contactRelay, { common: 'ground' });
  assert.deepEqual(pins, { no: null, nc: 0 });
  set({ detected: true });
  assert.deepEqual(pins, { no: 0, nc: null });
  assert.equal(device.state().on, true);
  device.power(false);
  assert.deepEqual(pins, { no: null, nc: 0 });
  assert.equal(device.state().active, false);
  device.power(true);
  assert.equal(device.state().noClosed, true);
  const open = rig(contactRelay, {});
  open.set({ detected: true });
  assert.deepEqual(open.pins, { no: null, nc: null });
});
test('a held key toggles once, releasing holds the output and a power cycle invalidates the startup sample', () => {
  const { device, set } = rig(keyLatchRelay, {});
  set({ pressed: true });
  assert.equal(device.state().configured, false);
  set({ initialOn: false, pressed: false });
  assert.equal(device.state().configured, true);
  set({ pressed: true });
  assert.equal(device.state().on, true);
  set({ pressed: true });
  assert.equal(device.state().on, true);
  set({ pressed: false });
  assert.equal(device.state().on, true);
  set({ pressed: true });
  assert.equal(device.state().on, false);
  device.power(false);
  set({ initialOn: true });
  device.power(true);
  assert.equal(device.state().configured, false);
  set({ initialOn: true });
  assert.equal(device.state().on, true);
});
test('wet probe releases a normally dry-active relay', () => {
  const { device, set } = rig(contactRelay, { invert: true });
  assert.equal(device.state().on, true);
  set({ detected: true });
  assert.equal(device.state().ncClosed, true);
  device.power(false);
  set({ detected: false });
  assert.equal(device.state().on, false);
  device.power(true);
  assert.equal(device.state().on, true);
});
test('thermostat latches between limits and deactivates at the exact stop', () => {
  const { device, set } = rig(limitRelay, {});
  assert.equal(device.state().configured, false);
  set({ reading: 10, cutIn: 18, cutOut: 20 });
  assert.equal(device.state().on, true);
  set({ reading: 19 });
  assert.equal(device.state().on, true);
  set({ reading: 20 });
  assert.equal(device.state().on, false);
  set({ reading: 18 });
  assert.equal(device.state().on, true);
  set({ reading: 22, cutIn: 22, cutOut: 20 });
  assert.equal(device.state().on, true);
  set({ reading: 21 });
  assert.equal(device.state().on, true);
  set({ reading: 20 });
  assert.equal(device.state().on, false);
  set({ cutIn: 20 });
  assert.equal(device.state().configured, false);
});
test('a missing stop threshold or reading never acts as a configured zero', () => {
  const { device, set } = rig(limitRelay, {});
  set({ cutIn: 10 });
  assert.equal(device.state().configured, false);
  set({ cutOut: 0 });
  assert.equal(device.state().configured, false);
  set({ reading: 11 });
  assert.equal(device.state().on, true);
});
test('strict charge threshold does not close on equality or reverse the specified mode', () => {
  const { device, set } = rig(limitRelay, { direction: 'falling', strict: true });
  set({ reading: 10, cutIn: 10, cutOut: 14 });
  assert.equal(device.state().on, false);
  set({ reading: 9 });
  assert.equal(device.state().on, true);
  set({ reading: 14 });
  assert.equal(device.state().on, true);
  set({ reading: 15 });
  assert.equal(device.state().on, false);
  set({ reading: 19, cutIn: 18 });
  assert.equal(device.state().configured, false);
});
