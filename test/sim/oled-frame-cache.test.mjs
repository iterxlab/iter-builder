/**
 * [INPUT]: 依赖 OLED 设备定义与 node:crypto；直接执行真实 I2C 命令，不需要引擎或固件。
 * [OUTPUT]: 帧编码复用、RAM/面板映射/复位失效、显示标志与返回值修改隔离的回归。
 * [POS]: test/sim 的单色 OLED 性能优化语义证据。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { ssd1306, sh1106 } from '../../src/sim/devices/display/ssd1306.mjs';

function oled(def = ssd1306) {
  let bus;
  // A 16-column panel centred on the controller's segments: A1 shows RAM column xOffset at x = 0, A0 shows it at x = 15.
  const xOffset = def === sh1106 ? 58 : 56;
  const device = def.create({ params: { width: 16, height: 16, address: 0x3c, xOffset }, mark() {}, emit() {}, i2c(address, peer) { bus = peer; } });
  const write = (control, bytes) => { bus.begin(); bus.write(control); for (const byte of bytes) bus.write(byte); };
  const command = (...bytes) => write(0, bytes);
  const data = (...bytes) => write(0x40, bytes);
  const position = () => command(0xb0, xOffset & 15, 0x10 | (xOffset >> 4));
  command(0xa1, 0xc8); position();
  return { device, command, data, position };
}

test('unchanged OLED observations encode once, including identical RAM writes and address/flag commands', (t) => {
  const original = crypto.createHash;
  const hash = t.mock.method(crypto, 'createHash', (...args) => original(...args));
  syncBuiltinESMExports();
  t.after(() => { hash.mock.restore(); syncBuiltinESMExports(); });
  const o = oled();
  o.data(1);
  const first = o.device.state().frame;
  o.device.state(); o.device.publish();
  o.command(0xaf, 0xa7, 0xa5, 0x81, 31, 0x2f);
  o.position(); o.data(1); o.command(0xa1, 0xc8, 0x40, 0xd3, 0);
  const state = o.device.state();
  assert.deepEqual(state.frame, first);
  assert.deepEqual([state.on, state.inverted, state.allOn, state.contrast, state.scrolling], [true, true, true, 31, true]);
  const published = o.device.publish();
  assert.deepEqual([published.data.sha256, published.data.on, published.data.inverted, published.data.allOn], [first.sha256, true, true, true]);
  assert.equal(hash.mock.callCount(), 1, 'unchanged pixels are neither mapped nor hashed again');
});

test('OLED frames refresh after changed RAM, each mapping register and reset for both controllers', () => {
  for (const def of [ssd1306, sh1106]) {
    for (const [commands, pixel] of [[[0xa0], 15], [[0xc0], 15 * 16], [[0x7f], 16], [[0xd3, 63], 16]]) {
      const o = oled(def); o.data(1);
      o.device.state(); o.device.publish();
      o.command(...commands);
      const expected = Buffer.alloc(32); expected[pixel >> 3] = 0x80 >> (pixel & 7);
      const mapped = o.device.state().frame;
      assert.deepEqual(Buffer.from(mapped.data, 'base64'), expected, `${def.type}: ${commands}`);
      assert.equal(o.device.publish().data.sha256, mapped.sha256);
      o.position(); o.data(0);
      assert.deepEqual(Buffer.from(o.device.state().frame.data, 'base64'), Buffer.alloc(32), 'RAM update invalidates a warm frame');
      o.position(); o.data(1); o.device.state();
      o.device.power(false);
      assert.deepEqual(Buffer.from(o.device.state().frame.data, 'base64'), Buffer.alloc(32), 'power reset invalidates a warm frame');
    }
  }
});

test('changing a returned OLED frame cannot corrupt later observations or publications', () => {
  const o = oled(); o.data(1);
  const expected = o.device.state().frame;
  const observed = o.device.state().frame;
  observed.data = 'corrupt'; observed.sha256 = 'corrupt'; observed.width = 0;
  assert.deepEqual(o.device.state().frame, expected);
  const published = o.device.publish();
  assert.equal(published.data.sha256, expected.sha256);
  published.data.data = 'corrupt';
  assert.deepEqual(o.device.state().frame, expected);
  assert.equal(o.device.publish(), null, 'publication deduplication still sees the real frame');
});
