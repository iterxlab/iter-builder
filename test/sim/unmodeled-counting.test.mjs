/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同与世界装配；测试自己推进时钟、自己当 MCU 发 I2C 与串口字节。
 * [OUTPUT]: HOST_CONTRACT §9.1 的计数规则离线回归：固件发来模型命令表里没有的命令码（或访问保留寄存器）时，
 *           手写模型计 unmodeled 并发 unmodeled 事件，不再混进 ignored（ignored 只留给手册定义了“不受理”的情形）。
 *           覆盖 mhz19、pms5003、ld2410（UART）与 aht、scd30、scd40、sgp30、tsl2591（I2C）。
 * [POS]: test/sim 的外设模型证据，npm test 必跑；不需要工具链与网络。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function bench(device) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'i2c', 'gpio-in', 'gpio-out', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, uartIndex: () => 0, i2cIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { uart: 1, i2c: 1 } });
  port.powered = true;
  const rx = [];
  port.uart[0].feed = (byte) => { rx.push(byte); return true; };
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', ...device }] }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const bus = port.i2c[0];
  return {
    advance,
    state: () => w.report().d.state,
    unmodeledEvents: () => events.filter((e) => e.device === 'd' && e.kind === 'unmodeled').map((e) => e.data),
    uart: (bytes) => { for (const byte of bytes) port.uart[0].fromMcu(byte); },
    received: () => [...rx],
    write: (address, bytes) => { bus.start(); const ack = bus.connect(address, true); const acks = bytes.map((b) => bus.write(b)); bus.stop(); return [ack, ...acks]; },
    read: (address, n) => { bus.start(); if (!bus.connect(address, false)) { bus.stop(); return null; } const out = Array.from({ length: n }, (_, i) => bus.read(i < n - 1)); bus.stop(); return out; },
  };
}
const S = 1e6;
const counts = (s) => [s.unmodeled, s.ignored];

test('mhz19: a command without a public basis (0xA2) is unmodeled, gets no answer and is not "ignored"', async () => {
  const b = await bench({ type: 'mhz19', pins: { tx: 'TX', rx: 'RX' } });
  b.uart([0xff, 0x01, 0xa2, 0, 0, 0, 0, 0, 0x5d]);
  b.advance(10_000);
  assert.equal(b.state().unmodeled, 1);
  assert.deepEqual(b.received(), []);
  assert.equal(b.state().ignored, undefined, 'mhz19 has no datasheet-defined drop to count');
  assert.deepEqual(b.unmodeledEvents(), [{ reason: 'command not in the module manual', command: 0xa2 }]);
});

/* 0x85：帧格式与 d4..d5（钳位前读数）有实物抓包与固件分析为据，d2..d3 / d6..d7 是原始字参数（mhz19.mjs 文件头） */
test('mhz19b answers the off-manual 0x85 with the unclamped reading in d4..d5 and the raw words as given; mhz19c does not', async () => {
  const b = await bench({ type: 'mhz19', pins: { tx: 'TX', rx: 'RX' }, ppm: 2600, range: '2000' });
  b.uart([0xff, 0x01, 0x85, 0, 0, 0, 0, 0, 0x7a]);
  b.advance(20_000);
  const body = [0xff, 0x85, 0x06, 0x15, 2600 >> 8, 2600 & 0xff, 0x00, 0x00];
  assert.deepEqual(b.received(), [...body, -body.slice(1).reduce((a, x) => a + x, 0) & 0xff], 'not clamped to the 2000 ppm range');
  assert.equal(b.state().unmodeled, 0);
  const c = await bench({ type: 'mhz19', pins: { tx: 'TX', rx: 'RX' }, model: 'mhz19c' });
  c.uart([0xff, 0x01, 0x85, 0, 0, 0, 0, 0, 0x7a]);
  c.advance(20_000);
  assert.deepEqual(c.received(), []);
  assert.equal(c.state().unmodeled, 1);
});

test('pms5003: an unknown command word with a valid checksum is unmodeled; a bad checksum stays ignored', async () => {
  const b = await bench({ type: 'pms5003', pins: { tx: 'TX', rx: 'RX' } });
  const frame = (cmd, dl) => { const f = [0x42, 0x4d, cmd, 0, dl]; const sum = f.reduce((a, x) => a + x, 0); return [...f, sum >> 8, sum & 0xff]; };
  b.uart(frame(0xe5, 0));
  b.uart([0x42, 0x4d, 0xe1, 0, 0, 0, 0]);
  b.advance(10_000);
  assert.deepEqual(counts(b.state()), [1, 1]);
  assert.deepEqual(b.unmodeledEvents(), [{ reason: 'command not in the command table', command: 0xe5 }]);
});

test('ld2410: a command word outside the protocol is unmodeled and not answered', async () => {
  const b = await bench({ type: 'ld2410', pins: { tx: 'TX', rx: 'RX' } });
  b.uart([0xfd, 0xfc, 0xfb, 0xfa, 0x02, 0x00, 0x77, 0x00, 0x04, 0x03, 0x02, 0x01]);
  b.advance(10_000);
  assert.deepEqual(counts(b.state()), [1, 0]);
  assert.deepEqual(b.unmodeledEvents(), [{ reason: 'command word not in the protocol', command: 0x77 }]);
});

test('aht20: a command byte the datasheet does not list is unmodeled; a command while busy stays ignored', async () => {
  const b = await bench({ type: 'aht', pins: { sda: 'SDA', scl: 'SCL' } });
  b.advance(1 * S);
  b.write(0x38, [0x55]);
  assert.deepEqual(counts(b.state()), [1, 0]);
  assert.deepEqual(b.unmodeledEvents(), [{ reason: 'command not in the datasheet', bytes: [0x55] }]);
  b.write(0x38, [0xac, 0x33, 0x00]);
  b.write(0x38, [0xac, 0x33, 0x00]);
  assert.deepEqual(counts(b.state()), [1, 1], 'the second trigger arrives during the conversion');
});

test('scd30: a command outside the interface description is unmodeled', async () => {
  const b = await bench({ type: 'scd30', pins: { sda: 'SDA', scl: 'SCL' } });
  b.advance(3 * S);
  b.write(0x61, [0x12, 0x34]);
  assert.deepEqual(counts(b.state()), [1, 0]);
  assert.deepEqual(b.unmodeledEvents(), [{ reason: 'command not in the interface description', command: '0x1234' }]);
});

test('scd40: an unknown command and an SCD41-only command are NACKed and unmodeled, not "rejected"', async () => {
  const b = await bench({ type: 'scd40', pins: { sda: 'SDA', scl: 'SCL' } });
  b.advance(2 * S);
  assert.deepEqual(b.write(0x62, [0x12, 0x34]), [true, true, false]);
  assert.deepEqual(b.write(0x62, [0x21, 0x9d]), [true, true, false], 'measure_single_shot is SCD41 only');
  assert.deepEqual([b.state().unmodeled, b.state().rejected], [2, 0]);
  assert.deepEqual(b.unmodeledEvents(), [{ reason: 'command not in Table 9', command: '0x1234' }, { reason: 'command not available on scd40', command: '0x219d' }]);
});

test('sgp30: a command outside Table 10 is unmodeled and leaves nothing to read', async () => {
  const b = await bench({ type: 'sgp30', pins: { sda: 'SDA', scl: 'SCL' } });
  b.advance(1000);
  b.write(0x58, [0x20, 0x99]);
  b.advance(20_000);
  assert.equal(b.read(0x58, 3), null);
  assert.equal(b.state().unmodeled, 1);
  assert.deepEqual(b.unmodeledEvents(), [{ reason: 'command not in Table 10', command: 0x2099 }]);
});

test('tsl2591: reserved registers and reserved command codes are unmodeled; writing a read-only register stays ignored', async () => {
  const b = await bench({ type: 'tsl2591', pins: { sda: 'SDA', scl: 'SCL' } });
  b.write(0x29, [0xa0 | 0x02, 0x12]);       // normal transaction, reserved address 0x02
  b.write(0x29, [0xe0 | 0x05]);             // special function 0x05 is reserved
  b.write(0x29, [0xa0 | 0x12, 0x00]);       // ID register is read-only
  assert.deepEqual(counts(b.state()), [2, 1]);
  assert.deepEqual(b.unmodeledEvents().map((e) => e.register ?? e.command), [0x02, 0xe5]);
});
