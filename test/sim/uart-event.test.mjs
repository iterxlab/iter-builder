/**
 * [INPUT]: uart-harness 的真实 McuPort + 外设世界。
 * [OUTPUT]: uart-event 离线回归：table 格式按项目帧表发帧、表外事件号与缺帧表在调度/加载前失败、RDM6300 帧（ASCII 卡号 + 异或校验）与在场重发、
 *           离场停止、条码 line 格式与结束符、MCU 发来的字节计 unmodeled、目录条目（只有 rx 必接）。
 * [POS]: test/sim 中无需工具链的串口事件源行为测试；取舍依据见 src/sim/devices/uart/uart-event.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { em4100Frame } from '../../src/sim/devices/uart/uart-event.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const hex = (bytes) => Buffer.from(bytes).toString('hex');

test('catalog: only the module TX (MCU rx) is required; the baud default is the model', () => {
  const entry = describeDevices().find((d) => d.type === 'uart-event');
  assert.deepEqual(entry.pins, ['rx']);
  assert.deepEqual(entry.optionalPins, ['tx']);
  assert.equal(entry.params.baud.default, null);
  assert.deepEqual(entry.actions, ['event']);
});

test('table format: a recognized command sends its configured frame; unknown ids and a missing table fail before the run', async () => {
  const h = await uartWorld([{ id: 'v', type: 'uart-event', model: 'su-03t', baud: 9600, pins: { tx: 'TX', rx: 'RX' }, frames: '1=AA 55 01 55 AA; 2=aa5502 55aa' }]);
  h.act({ device: 'v', action: 'event', id: 2 });
  h.advance(20 * MS);
  assert.equal(hex(h.take()), 'aa550255aa');
  assert.throws(() => h.act({ device: 'v', action: 'event', id: 3 }), /not in frames/);
  await assert.rejects(uartWorld([{ id: 'v', type: 'uart-event', model: 'su-03t', baud: 9600, pins: { rx: 'RX' } }]), /frames/);
  await assert.rejects(uartWorld([{ id: 'v', type: 'uart-event', model: 'su-03t', pins: { rx: 'RX' }, frames: '1=01' }]), /give baud/);
  const s = h.state('v');
  assert.deepEqual([s.format, s.events, s.sent, s.last], ['table', 1, 5, '2']);
});

test('RDM6300: 02 + ASCII card number + XOR checksum + 03, repeated while the card stays in the field', async () => {
  // RDM6300 spec example: card 62E3086CED has checksum 08H.
  assert.equal(Buffer.from(em4100Frame('62E3086CED')).toString('latin1'), '\x0262E3086CED08\x03');
  // Card 1A00C4D2E3: checksum = 1A ^ 00 ^ C4 ^ D2 ^ E3.
  const check = (0x1a ^ 0x00 ^ 0xc4 ^ 0xd2 ^ 0xe3).toString(16).toUpperCase().padStart(2, '0');
  assert.equal(Buffer.from(em4100Frame('1a00c4d2e3')).toString('latin1'), `\x021A00C4D2E3${check}\x03`);
  const h = await uartWorld([{ id: 'r', type: 'uart-event', model: 'rdm6300', pins: { rx: 'RX' }, repeatMs: 100 }]);
  h.act({ device: 'r', action: 'event', tag: '1A00C4D2E3' });
  h.advance(250 * MS);
  assert.equal(h.take().length, 3 * 14, 'sent at 0, 100 and 200 ms');
  h.act({ device: 'r', action: 'event', present: false });
  h.advance(500 * MS);
  assert.equal(h.take().length, 0);
  assert.throws(() => h.act({ device: 'r', action: 'event', tag: '123' }), /10 hexadecimal/);
});

test('line format: the barcode text with the configured terminator', async () => {
  await assert.rejects(uartWorld([{ id: 'g', type: 'uart-event', model: 'gm65', pins: { rx: 'RX' } }]), /suffix/);
  const h = await uartWorld([{ id: 'g', type: 'uart-event', model: 'gm65', pins: { rx: 'RX' }, suffix: '0d0a' }]);
  h.act({ device: 'g', action: 'event', text: '6901234567892' });
  h.advance(50 * MS);
  assert.equal(h.text(), '6901234567892\r\n');
});

test('bytes from the MCU are recorded and counted unmodeled once per burst', async () => {
  const h = await uartWorld([{ id: 'v', type: 'uart-event', model: 'generic', baud: 9600, pins: { tx: 'TX', rx: 'RX' }, frames: '1=01' }]);
  h.send([0xaa, 0x55, 0x01]);
  h.advance(50 * MS);
  h.send([0x02]);
  h.advance(50 * MS);
  const s = h.state('v');
  assert.equal(s.received, 4);
  assert.equal(s.unmodeled, 2);
});
