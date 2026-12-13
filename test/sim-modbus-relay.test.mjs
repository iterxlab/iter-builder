/**
 * [INPUT]: 真实 UART 世界、Modbus CRC、两个继电器系列供应商命令样例。
 * [OUTPUT]: 核对单路开关、批量写入、状态读回、定时恢复与非法帧隔离。
 * [POS]: 测试收发器和从站连接后的行为，不依赖实物或固件工具链。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { MS, uartWorld } from './sim/uart-harness.mjs';
import { crc16Modbus, modbusParam } from '../src/sim/devices/uart/modbus.mjs';

const cmd = (data) => {
  const crc = crc16Modbus(data);
  return [...data, crc & 255, crc >>> 8];
};
const bytes = (hex) => [...Buffer.from(hex.replaceAll(' ', ''), 'hex')];
const world = (modbus) => uartWorld([{
  id: 'rs', type: 'rs485', chip: 'tp8485e', autoDirection: true,
  pins: { tx: 'TX', rx: 'RX' }, baud: 9600, modbus,
}]);
const exchange = (h, tx) => { h.port.uart[0].send(tx); h.advance(30 * MS); return h.take(); };

test('4/8 路协议按线圈号开关、翻转、读回，不操作输入端', async () => {
  const h = await world({ address: 1, relay: { profile: 'rtu', channels: 8 } });
  const set = bytes('01 05 00 07 FF 00 3D FB');
  const flip = bytes('01 05 00 00 5A 00 F7 6A');
  const read = bytes('01 01 00 00 00 08 3D CC');
  assert.deepEqual(exchange(h, set), set);
  assert.equal(h.state('rs').relayMask, 128);
  assert.deepEqual(exchange(h, read), cmd([1, 1, 1, 128]));
  assert.deepEqual(exchange(h, flip), flip);
  assert.equal(h.state('rs').relayMask, 127);
  assert.deepEqual(exchange(h, bytes('01 05 00 00 55 00 F2 9A')), bytes('01 05 00 00 55 00 F2 9A'));
  assert.deepEqual(exchange(h, read), cmd([1, 1, 1, 126]));
  const all = bytes('01 0F 00 00 00 08 01 FF BE D5');
  assert.deepEqual(exchange(h, all), all);
  assert.equal(h.state('rs').relayMask, 255);
  assert.deepEqual(exchange(h, bytes('01 05 00 00 00 00 CD CA')), bytes('01 05 00 00 00 00 CD CA'));
  assert.deepEqual(exchange(h, cmd([1, 1, 0, 0, 0, 2])), cmd([1, 1, 1, 2]));
  assert.deepEqual(exchange(h, cmd([1, 2, 0, 0, 0, 8])), cmd([1, 0x82, 1]));
});

test('DAM 手动模式用供应商默认 FF，批写只回显起始和数量，脉冲到期独立回退', async () => {
  const h = await world({ address: 255, relay: { profile: 'dam', channels: 2 } });
  const single = bytes('FF 05 00 00 FF 00 99 E4');
  assert.deepEqual(exchange(h, single), single);
  assert.deepEqual(exchange(h, cmd([255, 1, 0, 0, 0, 2])), bytes('FF 01 01 01 A1 A0'));
  assert.deepEqual(exchange(h, cmd([255, 15, 0, 0, 0, 2, 1, 0])), cmd([255, 15, 0, 0, 0, 2]));
  const pulse = bytes('FF 10 00 03 00 02 04 00 04 00 14 C5 9F');
  assert.deepEqual(exchange(h, pulse), bytes('FF 10 00 03 00 02 A4 16'));
  assert.equal(h.state('rs').relayMask, 1);
  h.advance(1960 * MS);
  assert.equal(h.state('rs').relayMask, 1);
  h.advance(50 * MS);
  assert.equal(h.state('rs').relayMask, 0);
  const off = bytes('FF 10 00 03 00 02 04 00 02 00 1E A5 99');
  assert.deepEqual(exchange(h, off), bytes('FF 10 00 03 00 02 A4 16'));
  assert.equal(h.state('rs').relayMask, 0);
  h.advance(3000 * MS);
  assert.equal(h.state('rs').relayMask, 1);
  assert.deepEqual(exchange(h, cmd([255, 5, 0, 0, 85, 0])), cmd([255, 0x85, 3]));
});

test('闪开 700 ms，覆盖同路命令只取消该路定时', async () => {
  const h = await world({ address: 1, relay: { profile: 'rtu', channels: 4 } });
  const pulse = bytes('01 05 02 00 07 00 CE 42');
  assert.deepEqual(exchange(h, pulse), pulse);
  assert.equal(h.state('rs').relayMask, 1);
  h.advance(690 * MS);
  assert.equal(h.state('rs').relayMask, 0);
  exchange(h, pulse);
  exchange(h, bytes('01 05 02 01 08 00 9A 72'));
  exchange(h, bytes('01 05 00 00 FF 00 8C 3A'));
  h.advance(900 * MS);
  assert.equal(h.state('rs').relayMask, 1);
});

test('地址、字节数、CRC、通道边界与常规从站隔离', async () => {
  const h = await world({ address: 1, relay: { profile: 'rtu', channels: 4 } });
  for (const bad of [
    bytes('01 05 00 00 FF 00 8C 3B'), cmd([2, 5, 0, 0, 255, 0]), cmd([0, 5, 0, 0, 255, 0]),
  ]) assert.deepEqual(exchange(h, bad), []);
  assert.deepEqual(exchange(h, cmd([1, 5, 0, 4, 255, 0])), cmd([1, 0x85, 2]));
  assert.deepEqual(exchange(h, cmd([1, 5, 0, 0, 255])), cmd([1, 0x85, 3]));
  assert.deepEqual(exchange(h, cmd([1, 15, 0, 0, 0, 8, 1, 255])), cmd([1, 0x8f, 2]));
  assert.equal(h.state('rs').relayMask, 0);
  const old = await world({ address: 1, holding: { 1: 0 } });
  assert.deepEqual(exchange(old, cmd([1, 5, 0, 0, 255, 0])), cmd([1, 0x85, 1]));
  assert.equal(old.state('rs').relayMask, null);
  for (const value of [
    { address: 255 }, { address: 0, relay: { profile: 'dam', channels: 2 } },
    { address: 1, relay: { profile: 'rtu', channels: 2 } },
    { address: 1, relay: { profile: 'dam', channels: 4 } },
    { address: 1, relay: { profile: 'dam', channels: 2 }, holding: {} },
  ]) assert.equal(modbusParam.check(value), false);
});
