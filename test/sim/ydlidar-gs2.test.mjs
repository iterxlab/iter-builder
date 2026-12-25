/**
 * [INPUT]: 依赖 ./uart-harness；不需要固件、工具链与网络。
 * [OUTPUT]: ydlidar 的 GS2 型号离线回归。报文取自 EAI《YDLIDAR GS2 开发手册》V1.6.1（2022-06-17）印刷页码：
 *           p.3 报文结构；pp.4–8 各命令的收发示例；p.6 扫描帧 322 字节（环境 2 字节 + 160 点，低 9 位距离 mm、高 7 位强度）；p.10 校验为包头之后逐字节累加；
 *           p.15 上电不自动扫描、扫描中只接受停止；数据手册 V1.6 p.4 量程 25–300 mm、频率 7.5–28 Hz、p.6 默认 921600。
 * [POS]: test/sim 的外设模型证据，npm test 必跑；其他型号在 test/ydlidar.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const HEAD = [0xa5, 0xa5, 0xa5, 0xa5];
const packet = (address, type, data = []) => {
  const body = [address, type, data.length & 0xff, data.length >> 8, ...data];
  return [...HEAD, ...body, body.reduce((sum, v) => sum + v, 0) & 0xff];
};
async function gs2(extra = {}) {
  const b = await uartWorld([{ id: 'd', type: 'ydlidar', model: 'gs2', pins: { tx: 'TX', rx: 'RX' }, ...extra }]);
  b.ask = (bytes, ms = 5) => { b.send(bytes); b.advance(ms * MS); return b.take(); };
  b.unmodeled = () => b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.command);
  return b;
}

test('the packets printed in the manual are built and answered as printed (pp.4-6)', async () => {
  const b = await gs2();
  assert.deepEqual(packet(0x00, 0x60), [0xa5, 0xa5, 0xa5, 0xa5, 0x00, 0x60, 0x00, 0x00, 0x60]);
  assert.equal(b.state('d').baud, 921600);
  b.advance(1000 * MS);
  assert.deepEqual(b.take(), [], 'ranging does not start by itself (p.15)');
  assert.deepEqual(b.ask(packet(0, 0x60)), [0xa5, 0xa5, 0xa5, 0xa5, 0x01, 0x60, 0x00, 0x00, 0x61]);
  assert.deepEqual(b.ask(packet(0, 0x64)), packet(1, 0x64));
});

test('a scan frame carries 160 points of 9-bit distance and 7-bit intensity (p.6, p.9)', async () => {
  const b = await gs2({ distance: 300, intensity: 127 });
  assert.deepEqual(b.ask(packet(0, 0x63)), packet(1, 0x63));
  b.advance(140 * MS);
  const frame = b.take();
  assert.equal(frame.length, 4 + 4 + 322 + 1);
  assert.deepEqual(frame.slice(0, 8), [...HEAD, 0x01, 0x63, 0x42, 0x01]);
  assert.equal(frame.at(-1), frame.slice(4, -1).reduce((sum, v) => sum + v, 0) & 0xff);
  for (let i = 10; i < 330; i += 2) {
    assert.equal(((frame[i + 1] << 8) | frame[i]) & 0x1ff, 300);
    assert.equal(frame[i + 1] >> 1, 127);
  }
  b.act({ device: 'd', action: 'set', distance: 25, intensity: 3 });
  b.advance(134 * MS);
  const next = b.take();
  assert.deepEqual(next.slice(10, 12), [25, 3 << 1]);
  assert.equal(b.state('d').frames, 2);
  assert.deepEqual(b.ask(packet(0, 0x64)), packet(1, 0x64));
  b.advance(500 * MS);
  assert.deepEqual(b.take(), []);
  assert.equal(b.state('d').scanning, false);
});

test('edge mode is set and read back per address and runs at a fixed 10 Hz (p.8)', async () => {
  const b = await gs2();
  assert.deepEqual(b.ask(packet(1, 0x69, [0xff])), packet(1, 0x69, [0]));
  assert.deepEqual(b.ask(packet(1, 0x69, [1])), packet(1, 0x69, [1]));
  assert.deepEqual(b.ask(packet(1, 0x69, [0xff])), packet(1, 0x69, [1]));
  b.ask(packet(0, 0x63));
  b.advance(1000 * MS);
  assert.equal(b.state('d').frames, 10);
});

test('a new baud rate takes effect after the soft restart (pp.7-8)', async () => {
  const b = await gs2();
  assert.deepEqual(b.ask(packet(0, 0x68, [1])), packet(1, 0x68, [1]));
  assert.equal(b.state('d').baud, 921600);
  assert.deepEqual(b.ask(packet(1, 0x67)), packet(1, 0x67));
  assert.equal(b.state('d').baud, 512000);
});

test('per-unit parameters and version answer only when the project gives them (pp.4-5)', async () => {
  const none = await gs2();
  assert.deepEqual(none.ask(packet(0, 0x61)), []);
  assert.deepEqual(none.ask(packet(0, 0x62)), []);
  assert.deepEqual(none.unmodeled(), [0x61, 0x62]);
  const serial = [...'2022061700000001'].map(Number);
  const b = await gs2({ compensation: [5000, 300, 4900, 310, -12], identity: [1, 6, 1, ...serial] });
  assert.deepEqual(b.ask(packet(0, 0x61)), packet(1, 0x61, [0x88, 0x13, 0x2c, 0x01, 0x24, 0x13, 0x36, 0x01, 0xf4]));
  assert.deepEqual(b.ask(packet(0, 0x62)), packet(1, 0x62, [1, 6, 1, ...serial]));
});

test('bad checksums, other addresses, commands during a scan and firmware update are reported', async () => {
  const b = await gs2();
  assert.deepEqual(b.ask([...packet(0, 0x60).slice(0, -1), 0x00]), []);
  assert.deepEqual(b.ask(packet(2, 0x67)), []);
  assert.deepEqual(b.ask(packet(0, 0x0a)), []);
  b.ask(packet(0, 0x63));
  b.send(packet(0, 0x60));
  b.advance(5 * MS);
  assert.deepEqual(b.take(), []);
  assert.deepEqual(b.unmodeled(), [0x60, 0x67, 0x0a, 0x60]);
});

test('GS2 range, wiring and default distance', async () => {
  const load = (extra) => loadCircuit({ devices: [{ id: 'd', type: 'ydlidar', pins: { rx: 'RX', tx: 'TX' }, model: 'gs2', ...extra }] });
  await assert.rejects(load({ distance: 301 }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(load({ intensity: 128 }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(load({ compensation: [1, 2, 3] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(gs2({ pins: { rx: 'RX' } }), { code: 'SIM_CIRCUIT_INVALID' });
  assert.equal((await gs2()).state('d').distance, 150);
  const x2l = await uartWorld([{ id: 'd', type: 'ydlidar', pins: { rx: 'RX' } }]);
  assert.equal(x2l.state('d').distance, 1000);
});
