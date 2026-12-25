/**
 * [INPUT]: 依赖 ./uart-harness、./described-harness；不需要固件、工具链与网络。
 * [OUTPUT]: hcsr04-uart、hcsr04-i2c 的离线回归。期望字节与时间由无锡日晨物联《RCWL-9610》资料 V3.0 的公式算出：
 *           p.6（UART：9600 N 1，命令 0xA0，测完返回 BYTE_H、BYTE_M、BYTE_L，距离 mm = 24 位值 / 1000）、
 *           p.7（IIC：7 位地址 0x57，写 0x01 开始测距，等 120 ms 后直接读 3 字节，公式相同）、p.4（UART / IIC 测量周期 120 ms）。
 * [POS]: test/sim 的外设模型证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { one } from './described-harness.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const BYTE_MS = 10_000 / 9600;
const uart = (extra = {}) => uartWorld([{ id: 'd', type: 'hcsr04-uart', pins: { tx: 'TX', rx: 'RX' }, ...extra }]);
const unmodeled = (events) => events.filter((e) => e.kind === 'unmodeled').map((e) => e.data);
/* p.6：距离（mm）=（BYTE_H·65536 + BYTE_M·256 + BYTE_L）/ 1000 */
const millimetres = ([high, middle, low]) => (high * 65536 + middle * 256 + low) / 1000;

test('hcsr04-uart: 0xA0 returns three bytes in micrometres once the 120 ms cycle is over (p.4, p.6)', async () => {
  const b = await uart();
  b.advance(500 * MS);
  assert.deepEqual(b.take(), [], 'silent until asked');
  b.send([0xa0]);
  b.advance(119 * MS);
  assert.deepEqual(b.take(), []);
  b.advance(1 * MS + 4 * BYTE_MS * MS);
  /* 100 cm = 1 000 000 µm = 0x0F4240 */
  assert.deepEqual(b.take(), [0x0f, 0x42, 0x40]);
  assert.deepEqual(b.state('d'), { cm: 100, baud: 9600, pings: 1, unmodeled: 0 });
  b.act({ device: 'd', action: 'set', cm: 23.4 });
  b.send([0xa0]);
  b.advance(130 * MS);
  assert.equal(millimetres(b.take()), 234);
});

test('hcsr04-uart: the version request, unknown bytes and a request during a cycle are reported, not answered', async () => {
  const b = await uart();
  b.send([0xf1, 0x55]);
  b.advance(300 * MS);
  assert.deepEqual(b.take(), []);
  assert.deepEqual(unmodeled(b.events).map((e) => e.command), [0xf1, 0x55]);
  b.send([0xa0]);
  b.advance(50 * MS);
  b.send([0xa0]);
  b.advance(300 * MS);
  assert.equal(b.take().length, 3, 'one answer for the first request');
  assert.equal(b.state('d').pings, 1);
  assert.equal(b.state('d').unmodeled, 3);
});

test('hcsr04-uart: the manual gives one line rate, and power loss drops a running measurement', async () => {
  await assert.rejects(loadCircuit({ devices: [{ id: 'd', type: 'hcsr04-uart', pins: { tx: 'TX', rx: 'RX' }, baud: 115200 }] }), { code: 'SIM_CIRCUIT_INVALID' });
  const b = await uart();
  b.send([0xa0]);
  b.advance(60 * MS);
  b.act({ device: 'd', power: false });
  b.act({ device: 'd', power: true });
  b.advance(300 * MS);
  assert.deepEqual(b.take(), []);
});

test('hcsr04-i2c: write 0x01, wait 120 ms, read three bytes at 0x57 (p.7)', async () => {
  const b = await one('hcsr04-i2c', { cm: 250 });
  assert.equal(b.write(0x58, [0x01]), false);
  assert.equal(b.write(0x57, [0x01]), true);
  b.advance(120 * MS);
  assert.equal(millimetres(b.read(0x57, 3)), 2500);
  assert.deepEqual(b.state(), { cm: 250, pings: 1, reads: 1, unmodeled: 0 });
  /* 新距离要重新测一次才读得到 */
  b.send({ device: 'd', action: 'set', cm: 2 });
  assert.equal(millimetres(b.read(0x57, 3)), 2500);
  b.write(0x57, [0x01]);
  b.advance(120 * MS);
  assert.equal(millimetres(b.read(0x57, 3)), 20);
});

test('hcsr04-i2c: reading early and unknown commands have no documented result', async () => {
  const b = await one('hcsr04-i2c');
  assert.deepEqual(b.read(0x57, 3), [0xff, 0xff, 0xff]);
  b.write(0x57, [0x01]);
  b.advance(119 * MS);
  assert.deepEqual(b.read(0x57, 3), [0xff, 0xff, 0xff]);
  b.write(0x57, [0x02]);
  assert.equal(b.state().reads, 0);
  assert.equal(b.state().unmodeled, 3);
  assert.equal(unmodeled(b.events).at(-1).command, 0x02);
});
