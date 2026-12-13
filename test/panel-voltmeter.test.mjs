/**
 * [INPUT]: 直流表头输入、驱动电平与同款允许的测量区间。
 * [OUTPUT]: 固定轨、数字驱动、掉电、量程和悬空回归。
 * [POS]: 设备级测试，不会调用真实 ADC 或电源。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { panelVoltmeter } from '../src/sim/devices/output/panel-voltmeter.mjs';

function rig(params, hasPin = false) {
  let level = null, notify;
  const device = panelVoltmeter.create({
    params: { railVolts: 0, highVolts: 0, minV: 0, maxV: 0, ...params },
    mark() {}, has: () => hasPin,
    level: () => level,
    onPin: (_, f) => { notify = f; },
  });
  return {device, set(v) {level=v; notify?.(v);}};
}

test('fixed rail value follows power, never publishes the previous voltage when off', () => {
  const {device}=rig({railVolts:3.3,maxV:30});
  assert.equal(device.publish().data.volts,3.3);
  assert.equal(device.publish(),null);
  device.power(false);
  assert.deepEqual(device.state(),{defined:false,volts:null,outOfRange:false});
  device.power(true);
  assert.equal(device.state().volts,3.3);
});
test('only known drive levels produce a reading; outside-range values are not clamped', () => {
  const {device,set}=rig({highVolts:5,minV:2.5,maxV:36},true);
  assert.equal(device.state().defined,false);
  set(1); assert.equal(device.state().volts,5);
  set(0); assert.deepEqual(device.state(),{defined:false,volts:null,outOfRange:true});
  set(null); assert.deepEqual(device.state(),{defined:false,volts:null,outOfRange:false});
  assert.equal(rig({railVolts:33,maxV:30}).device.state().outOfRange,true);
});
test('zero volts on a driven line is distinct from an unknown input', () => {
  const {device,set}=rig({highVolts:3.3},true);
  set(0); assert.deepEqual(device.state(),{defined:true,volts:0,outOfRange:false});
  assert.equal(rig({}).device.state().volts,null);
  assert.equal(rig({railVolts:5,highVolts:3.3},true).device.state().volts,null);
});
