/**
 * [INPUT]: uart-harness 的真实 McuPort + 外设世界；测试自己当 MCU：写串口字节、驱动 DE / RE 引脚。
 * [OUTPUT]: rs485 / rs232 / Modbus RTU 从站离线回归：DE 低时 MCU 字节不上总线、DE 在字节中途变化计 truncated、DE 高且 RE 低时回显、
 *           场景 send 在 RE 低时交给 MCU、RE 高时 blocked、DE 高时争用（collision、unmodeled、不交付）、DE 悬空 unmodeled、tied 跳线、
 *           Modbus 03 / 04 / 06 / 16 应答与 CRC、异常 01 / 02 / 03、CRC 错与别的地址不应答、广播写不应答、t3.5 帧间隔；CRC-16/MODBUS 已知向量；
 *           模块级收发不冒认芯片。超出手册数据率计 unmodeled。rs232 收发与 uart-peer 同形。
 * [POS]: test/sim 中无需工具链的线路收发器行为测试；依据见 src/sim/devices/uart/transceiver.mjs 与 modbus.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { crc16Modbus } from '../../src/sim/devices/uart/modbus.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const CHAR_US = 1e7 / 9600; // 8N1 at 9600
const withCrc = (bytes) => { const c = crc16Modbus(bytes); return [...bytes, c & 0xff, c >> 8]; };

async function line(params = {}) {
  const h = await uartWorld([{ id: 'x', type: 'rs485', pins: { tx: 'TX', rx: 'RX', de: 'DE', re: 'RE' }, ...params }]);
  const pin = (name, level) => h.port.driver(name, level, null);
  /* MCU 写一串字节：每个字节在一个字符时间后（停止位结束）到达 */
  const write = (bytes) => { for (const b of bytes) { h.advance(CHAR_US); h.send([b]); } };
  return { ...h, pin, write };
}

test('catalog: chips by chip, optional DE/RE, send action, modbus parameter', () => {
  const entry = describeDevices().find((d) => d.type === 'rs485');
  assert.deepEqual(entry.chipsBy.values, {
    max485: ['MAX485', 'MAX485ESA'],
    max3485: ['MAX3485', 'MAX3485E'],
    sp3485: ['SP3485', 'SP3485E'],
    sp485e: ['SP485E'],
    tp8485e: ['TP8485E'],
    'module-logic': [],
  });
  assert.deepEqual(entry.optionalPins, ['de', 're']);
  assert.equal(entry.params.autoDirection.default, false);
  assert.deepEqual(describeDevices().find((d) => d.type === 'rs232').chips, ['MAX232', 'MAX3232', 'MAX3232E', 'SP3232E', 'SP3232', 'SP3232EEN']);
});

test('RS485 module-logic routes real bytes without advertising a chip alias', async () => {
  const x = await line({ chip: 'module-logic', pins: { tx: 'TX', rx: 'RX' }, autoDirection: true });
  x.write([0x41, 0x42]);
  assert.deepEqual(x.state('x').bus.map(({ from, hex }) => [from, hex]), [['mcu', '4142']]);
  x.advance(5 * MS);
  x.act({ device: 'x', action: 'send', hex: '0311' });
  x.advance(5 * MS);
  assert.deepEqual(x.take(), [3, 17]);
  assert.ok(!describeDevices().find(d => d.type === 'rs485').chips.includes('module-logic'));
});

test('CRC-16/MODBUS known vector', () => {
  /* MODBUS over Serial Line V1.02 附录 B 的计算方式；01 03 00 00 00 0A 的 CRC 是 0xCDC5（线上 C5 CD） */
  assert.equal(crc16Modbus([0x01, 0x03, 0x00, 0x00, 0x00, 0x0a]), 0xcdc5);
});

test('driver enable: DE low drops, DE high puts bytes on the bus, DE changing mid-byte truncates', async () => {
  const x = await line();
  x.pin('DE', 0); x.pin('RE', 1);
  x.write([0x41]);
  let s = x.state('x');
  assert.equal(s.dropped, 1); assert.equal(s.busBytes, 0);
  x.pin('DE', 1);
  x.write([0x42, 0x43]);
  s = x.state('x');
  assert.equal(s.sent, 2); assert.deepEqual(s.bus.map((b) => [b.from, b.hex]), [['mcu', '4243']]);
  x.advance(CHAR_US / 2); x.pin('DE', 0); x.advance(CHAR_US / 2); x.send([0x44]);
  assert.equal(x.state('x').truncated, 1, 'DE released before the stop bit');
});

test('receiver: RE low hears the scene and its own bytes, RE high blocks, DE high while the scene sends is contention', async () => {
  const x = await line();
  x.pin('DE', 0); x.pin('RE', 0);
  x.act({ device: 'x', action: 'send', hex: '0102' });
  x.advance(5 * MS);
  assert.deepEqual(x.take(), [1, 2]);
  x.pin('RE', 1);
  x.act({ device: 'x', action: 'send', hex: '03' });
  x.advance(5 * MS);
  assert.deepEqual(x.take(), []); assert.equal(x.state('x').blocked, 1);
  x.pin('DE', 1); x.pin('RE', 0);
  x.write([0x55]);
  assert.deepEqual(x.take(), [0x55], 'echo of its own byte');
  x.act({ device: 'x', action: 'send', hex: '04' });
  x.advance(5 * MS);
  const s = x.state('x');
  assert.deepEqual(x.take(), []); assert.equal(s.collisions, 1); assert.equal(s.unmodeled, 1);
});

test('floating DE is unmodeled; tied DE/RE straps work like wired levels', async () => {
  const f = await uartWorld([{ id: 'x', type: 'rs485', pins: { tx: 'TX', rx: 'RX' } }]);
  f.advance(CHAR_US); f.send([0x10]);
  assert.equal(f.state('x').unmodeled, 1);
  const t = await uartWorld([{ id: 'x', type: 'rs485', pins: { tx: 'TX', rx: 'RX' }, tied: { de: 0, re: 0 } }]);
  t.act({ device: 'x', action: 'send', text: 'hi' });
  t.advance(5 * MS);
  assert.equal(Buffer.from(t.take()).toString(), 'hi');
  await assert.rejects(uartWorld([{ id: 'x', type: 'rs485', pins: { tx: 'TX', rx: 'RX', de: 'DE' }, tied: { de: 1 } }]), /both wired and tied/);
});

test('Modbus RTU slave: 03, 06, 16 and 04 answers with CRC after the t3.5 silence', async () => {
  const x = await line({ modbus: { address: 7, holding: { 0: 0x1234, 1: 2, 2: 3 }, input: { 5: 99 } } });
  const ask = (req) => { x.pin('DE', 1); x.pin('RE', 1); x.write(withCrc(req)); x.advance(CHAR_US / 4); x.pin('DE', 0); x.pin('RE', 0); x.advance(20 * MS); return Buffer.from(x.take()).toString('hex'); };
  assert.equal(ask([7, 3, 0, 0, 0, 2]), Buffer.from(withCrc([7, 3, 4, 0x12, 0x34, 0, 2])).toString('hex'));
  assert.equal(ask([7, 6, 0, 1, 0x00, 0x2a]), Buffer.from(withCrc([7, 6, 0, 1, 0x00, 0x2a])).toString('hex'), 'echo of the request');
  assert.equal(ask([7, 0x10, 0, 1, 0, 2, 4, 0, 5, 0, 6]), Buffer.from(withCrc([7, 0x10, 0, 1, 0, 2])).toString('hex'));
  assert.equal(ask([7, 4, 0, 5, 0, 1]), Buffer.from(withCrc([7, 4, 2, 0, 99])).toString('hex'));
  const s = x.state('x').modbus;
  assert.deepEqual(s.holding, { 0: 0x1234, 1: 5, 2: 6 });
  assert.deepEqual(s.writes, [{ register: 1, value: 42 }, { register: 1, value: 5 }, { register: 2, value: 6 }]);
});

test('Modbus exceptions, foreign address, bad CRC and broadcast', async () => {
  const x = await line({ modbus: { address: 7, holding: { 0: 1 } } });
  const ask = (bytes) => { x.pin('DE', 1); x.pin('RE', 1); x.write(bytes); x.advance(CHAR_US / 4); x.pin('DE', 0); x.pin('RE', 0); x.advance(20 * MS); return Buffer.from(x.take()).toString('hex'); };
  assert.equal(ask(withCrc([7, 3, 0, 9, 0, 1])), Buffer.from(withCrc([7, 0x83, 2])).toString('hex'), 'illegal data address');
  assert.equal(ask(withCrc([7, 3, 0, 0, 0, 0])), Buffer.from(withCrc([7, 0x83, 3])).toString('hex'), 'quantity 0 is an illegal value');
  assert.equal(ask(withCrc([7, 5, 0, 0, 0xff, 0])), Buffer.from(withCrc([7, 0x85, 1])).toString('hex'), 'function 05 is not modeled: illegal function');
  assert.equal(ask(withCrc([8, 3, 0, 0, 0, 1])), '', 'another slave');
  const bad = withCrc([7, 3, 0, 0, 0, 1]); bad[6] ^= 1;
  assert.equal(ask(bad), '', 'CRC error');
  assert.equal(ask(withCrc([0, 6, 0, 0, 0, 9])), '', 'broadcast: executed, no reply');
  assert.equal(x.state('x').modbus.holding[0], 9);
});

test('data-rate rating and rs232 pass-through', async () => {
  const fast = await uartWorld([{ id: 'x', type: 'rs485', chip: 'max485', baud: 3_000_000, pins: { tx: 'TX', rx: 'RX' }, tied: { de: 0, re: 0 } }]);
  assert.equal(fast.state('x').unmodeled, 1);
  const r = await uartWorld([{ id: 'r', type: 'rs232', chip: 'max232', pins: { tx: 'TX', rx: 'RX' } }]);
  r.send('AB\n');
  r.act({ device: 'r', action: 'send', text: 'ok' });
  r.advance(5 * MS);
  const s = r.state('r');
  assert.deepEqual(s.lines, ['AB']); assert.equal(s.chip, 'max232'); assert.equal(s.unmodeled, 0);
  assert.equal(Buffer.from(r.take()).toString(), 'ok');
});
