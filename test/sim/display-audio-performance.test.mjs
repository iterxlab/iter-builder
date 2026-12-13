/**
 * [INPUT]: DCS 设备实例、实际 crypto 哈希计数与手动时钟。并口复用的工厂不属于设备实例。
 * [OUTPUT]: DCS/SSD1680未变帧编码预算、快照隔离、复位与I2S混合FIFO回归。
 * [POS]: test/sim 的设备模型性能行为证据。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import * as display from '../../src/sim/devices/display/dcs.mjs';
import { ssd1680 } from '../../src/sim/devices/display/ssd1680.mjs';
import { i2sMic } from '../../src/sim/devices/audio/i2s.mjs';
import { deviceIo } from './fixtures/device-io.mjs';

function countHashes(run) {
  const original = crypto.createHash; let calls = 0;
  crypto.createHash = (...args) => { calls++; return original(...args); }; syncBuiltinESMExports();
  try { run(() => calls); } finally { crypto.createHash = original; syncBuiltinESMExports(); }
}

test('all DCS controllers reuse unchanged pixels, preserve independent frames and invalidate actual writes', () => {
  const { dcsDevice, ...dcs } = display;
  assert.equal(typeof dcsDevice, 'function');
  assert.ok(Object.keys(dcs).length >= 7);
  for (const definition of Object.values(dcs)) countHashes((hashes) => {
    const b = deviceIo(definition, { width: 2, height: 2, mount: 'normal' });
    const first = b.device.state().frame;
    const expected = { ...first }; first.data = 'poison'; first.width = 999;
    assert.deepEqual(b.device.state().frame, expected);
    assert.equal(hashes(), 1, `${definition.type}: repeated state must not encode unchanged pixels`);
    assert.equal(b.device.publish().kind, 'frame'); assert.equal(b.device.publish(), null);
    b.command(0x11); b.command(0x29); b.command(0x21);
    const event = b.device.publish();
    assert.equal(event.data.on, true); assert.equal(event.data.inverted, true); assert.equal(event.data.sleep, false);
    assert.equal(hashes(), 1, 'display flags do not change pixel encoding');
    b.command(0x3a); b.data([0x55]); b.command(0x2c); b.data([0xf8, 0]);
    assert.equal(Buffer.from(b.device.state().frame.data, 'base64').readUInt16BE(0), 0xf800);
    assert.equal(hashes(), 2);
    b.command(0x2c); b.data([0xf8, 0]); b.device.state();
    assert.equal(hashes(), 2, 'writing the same pixel does not change encoding');
    b.command(0x01);
    assert.equal(b.device.state().frame.sha256, b.device.state().frame.sha256);
    assert.equal(hashes(), 2, 'software reset keeps pixel RAM');
    b.device.power(false);
    assert.equal(b.device.state().frame.sha256, expected.sha256);
    assert.equal(hashes(), 3, 'power loss clears pixel RAM');
  });
});

test('SSD1680 only reencodes completed refreshes; RAM, BUSY, reset and retained ink stay separate', () => countHashes((hashes) => {
  const b = deviceIo(ssd1680, { width: 8, height: 2, refreshMs: 10 });
  const first = b.device.state(); const white = first.bw.sha256;
  first.bw.data = 'poison'; first.red.sha256 = 'poison';
  assert.equal(b.device.state().bw.sha256, white);
  assert.equal(hashes(), 2, 'both unchanged ink planes encode once');
  b.command(0x24); b.data([0, 0x55]);
  assert.equal(b.device.state().bw.sha256, white); assert.equal(hashes(), 2);
  b.command(0x20); assert.equal(b.device.state().busy, true);
  b.advance(9999); assert.equal(b.device.state().bw.sha256, white);
  b.advance(1); const refreshed = b.device.state();
  assert.equal(refreshed.busy, false); assert.equal(refreshed.refreshes, 1);
  assert.equal(refreshed.bw.data, 'AFU='); assert.equal(hashes(), 4);
  assert.deepEqual(b.events[0].data.bw, refreshed.bw);
  b.events[0].data.bw.data = 'poison'; assert.equal(b.device.state().bw.data, 'AFU=');
  b.command(0x12); b.advance(10000); b.device.power(false); b.device.power(true);
  assert.equal(b.device.state().bw.data, 'AFU='); assert.equal(hashes(), 4, 'reset/power retain panel ink');
}));

test('I2S mic preserves FIFO order across partial reads, appends, exhaustion and power loss', () => {
  const b = deviceIo(i2sMic);
  b.device.actions.samples({ data: [1, 0, -2, 32767] });
  assert.deepEqual(b.read(2), [1, 0]); assert.deepEqual(b.device.state(), { queued: 2, sent: 2 });
  b.device.actions.samples({ data: [-32768, 8] });
  assert.deepEqual(b.read(6), [-2, 32767, -32768, 8, 0, 0]);
  assert.deepEqual(b.device.state(), { queued: 0, sent: 8 });
  b.device.actions.samples({ data: [9] }); b.device.power(false);
  assert.deepEqual(b.read(1), [0]); assert.deepEqual(b.device.state(), { queued: 0, sent: 9 });
});

test('I2S mic GPIO and hub consume one FIFO and retain the trailing-zero sent count', () => {
  const b = deviceIo(i2sMic, { bits: 16 }); b.device.actions.samples({ data: [0, 123, 0] });
  b.edge('ws', 0); b.edge('bclk', 1); b.edge('bclk', 0);
  assert.deepEqual(b.device.state(), { queued: 2, sent: 1 });
  assert.deepEqual(b.read(1), [123]);
  b.edge('ws', 1); b.edge('bclk', 1); b.edge('bclk', 0);
  b.edge('ws', 0); b.edge('bclk', 1); b.edge('bclk', 0);
  assert.deepEqual(b.device.state(), { queued: 0, sent: 2 });
});
