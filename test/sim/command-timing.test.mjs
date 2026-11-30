/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同与世界装配；测试自己推进时钟、自己当 MCU 发 I2C 字节。
 * [OUTPUT]: 命令式传感器“命令在规格书典型执行时间完成”的离线回归：SGP30 表 10 的 Typ. 列（iaq_init 2 ms、measure_iaq 10 ms、set_absolute_humidity 1 ms、
 *           measure_raw 20 ms、measure_test 200 ms）与表 6 tSR 典型 0.4 ms；SCD4x 手册只给最大值（表 9 / 分表“Max. command duration”）：
 *           没人访问时命令在上限完成；上限之内的读头与新命令按此刻已完成处理（应答可读、新命令执行、单次测量当场出结果）并计 unmodeled（带 atUs / maxUs），
 *           stop_periodic_measurement 分表写明的 500 ms 内新命令仍 rejected busy。
 *           描述文件设备（SHT2x/HTU21D、SHT4x、SGP40）的典型时长在 described-sensors.test.mjs。
 * [POS]: test/sim 的外设模型证据，npm test 必跑；预期时长按数据手册表格独立写出，不从模型回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function bench(device) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['i2c'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, i2cIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { i2c: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', ...device }] }), port, onEvent: (e) => events.push(e) });
  const bus = port.i2c[0];
  return {
    advance: (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    state: () => w.report().d.state,
    write: (address, bytes) => { bus.start(); const ack = bus.connect(address, true); const acks = bytes.map((b) => bus.write(b)); bus.stop(); return ack && acks.every(Boolean); },
    readable: (address) => { bus.start(); const ack = bus.connect(address, false); if (ack) bus.read(false); bus.stop(); return ack; },
    acks: (address, bytes) => { bus.start(); const ack = bus.connect(address, true); const acks = bytes.map((b) => bus.write(b)); bus.stop(); return [ack, ...acks]; },
    read: (address, n) => { bus.start(); if (!bus.connect(address, false)) { bus.stop(); return null; } const out = Array.from({ length: n }, (_, i) => bus.read(i < n - 1)); bus.stop(); return out; },
    events: (kind) => events.filter((e) => e.device === 'd' && e.kind === kind).map((e) => e.data),
  };
}
const crc8 = (bytes) => bytes.reduce((crc, byte) => { let c = crc ^ byte; for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x31) & 0xff : (c << 1) & 0xff; return c; }, 0xff);

/* 命令发出后第 typ − 1 µs 地址头仍 NACK（执行中，6.2 节），第 typ µs 被应答 */
function busyFor(b, address, bytes, us, label) {
  assert.ok(b.write(address, bytes), `${label}: command accepted`);
  b.advance(us - 1);
  assert.equal(b.readable(address), false, `${label}: still executing at ${us - 1} µs`);
  b.advance(1);
}

test('sgp30 commands complete at the Table 10 typical durations; soft reset at the Table 6 typical tSR', async () => {
  const b = await bench({ type: 'sgp30', pins: { sda: 'SDA', scl: 'SCL' } });
  b.advance(1000);
  busyFor(b, 0x58, [0x20, 0x03], 2000, 'iaq_init');
  assert.ok(b.write(0x58, [0x20, 0x08]));
  b.advance(9999);
  assert.equal(b.readable(0x58), false, 'measure_iaq: still executing at 9.999 ms');
  b.advance(1);
  assert.equal(b.readable(0x58), true, 'measure_iaq: result readable at 10 ms');
  busyFor(b, 0x58, [0x20, 0x61, 0x08, 0x33, crc8([0x08, 0x33])], 1000, 'set_absolute_humidity');
  assert.equal(b.state().humidityRaw, 0x0833);
  assert.ok(b.write(0x58, [0x20, 0x50]));
  b.advance(19_999);
  assert.equal(b.readable(0x58), false, 'measure_raw: still executing');
  b.advance(1);
  assert.equal(b.readable(0x58), true, 'measure_raw: readable at 20 ms');
  assert.ok(b.write(0x58, [0x20, 0x32]));
  b.advance(199_999);
  assert.equal(b.readable(0x58), false, 'measure_test: still executing');
  b.advance(1);
  assert.equal(b.readable(0x58), true, 'measure_test: readable at 200 ms');
  // General Call soft reset: tSR typ 0.4 ms
  assert.ok(b.write(0x00, [0x06]));
  b.advance(399);
  assert.equal(b.write(0x58, [0x36, 0x82]), false, 'inside tSR');
  b.advance(1);
  assert.ok(b.write(0x58, [0x36, 0x82]), 'after tSR');
});

/* SCD4x 的字：两个字节 + CRC-8（表 40） */
const scdWord = (v) => [v >> 8, v & 0xff, crc8([v >> 8, v & 0xff])];
const EARLY_READ = 'read header before the Table 9 maximum execution time elapsed';
const EARLY_COMMAND = 'command before the Table 9 maximum execution time of the previous command elapsed';

test('scd40 Table 9 times are upper bounds: a read header inside 1 ms is answered and counted unmodeled with how early, at 1 ms it is plain', async () => {
  const b = await bench({ type: 'scd40', pins: { sda: 'SDA', scl: 'SCL' } });
  b.advance(1_000_000);
  assert.ok(b.write(0x62, [0xe4, 0xb8]));
  b.advance(875);   // SensirionI2cScd4x 1.1.0 on ESP32-C3: delay(1) is one FreeRTOS tick, the read header came 875 µs after the command
  assert.deepEqual(b.read(0x62, 3), scdWord(0x8000), 'get_data_ready_status answered: no data yet');
  assert.deepEqual(b.events('unmodeled'), [{ reason: EARLY_READ, command: '0xe4b8', atUs: 875, maxUs: 1000 }]);
  assert.ok(b.write(0x62, [0x20, 0x2f]));
  b.advance(1000);
  assert.deepEqual(b.read(0x62, 3), scdWord(0x0440), 'get_sensor_variant read at the 1 ms bound');
  assert.deepEqual([b.state().unmodeled, b.state().rejected], [1, 0], 'a read at the bound is not counted');
});

test('scd40 a command inside the 1 ms bound of the previous command is executed and counted unmodeled, not rejected', async () => {
  const b = await bench({ type: 'scd40', pins: { sda: 'SDA', scl: 'SCL' } });
  b.advance(1_000_000);
  const offset = Math.round((2 * 0xffff) / 175);  // 2 °C, table 13
  assert.deepEqual(b.acks(0x62, [0x24, 0x1d, ...scdWord(offset)]), [true, true, true, true, true, true]);
  b.advance(300);
  assert.deepEqual(b.acks(0x62, [0x23, 0x18]), [true, true, true], 'get_temperature_offset accepted 300 µs after set_temperature_offset');
  b.advance(1000);
  assert.deepEqual(b.read(0x62, 3), scdWord(offset));
  assert.deepEqual(b.events('unmodeled'), [{ reason: EARLY_COMMAND, command: '0x2318', executing: '0x241d', atUs: 300, maxUs: 1000 }]);
  assert.deepEqual(b.events('rejected'), []);
});

test('scd40 stop_periodic_measurement keeps its stated 500 ms: commands inside are rejected busy, not unmodeled', async () => {
  const b = await bench({ type: 'scd40', pins: { sda: 'SDA', scl: 'SCL' } });
  b.advance(1000);
  assert.ok(b.write(0x62, [0x21, 0xb1]));
  b.advance(6_000_000);
  assert.ok(b.write(0x62, [0x3f, 0x86]));
  b.advance(499_999);
  assert.deepEqual(b.acks(0x62, [0x36, 0x82]), [true, true, false], 'get_serial_number at 499.999 ms');
  assert.deepEqual(b.events('rejected'), [{ command: '0x3682', reason: 'busy' }]);
  b.advance(1);
  assert.deepEqual(b.acks(0x62, [0x36, 0x82]), [true, true, true], 'get_serial_number at 500 ms');
  assert.equal(b.state().unmodeled, 0);
});

test('scd41 measure_single_shot: read_measurement inside the 5000 ms bound completes the measurement then and is counted unmodeled', async () => {
  const b = await bench({ type: 'scd41', pins: { sda: 'SDA', scl: 'SCL' }, co2: 900 });
  b.advance(1000);
  assert.ok(b.write(0x62, [0x21, 0x9d]));
  b.advance(4_999_500);  // delay(5000) on a FreeRTOS tick can end just short of 5000 ms
  assert.deepEqual(b.acks(0x62, [0xec, 0x05]), [true, true, true]);
  b.advance(1000);
  assert.deepEqual(b.read(0x62, 3), scdWord(900));
  assert.deepEqual(b.events('unmodeled'), [{ reason: EARLY_COMMAND, command: '0xec05', executing: '0x219d', atUs: 4_999_500, maxUs: 5_000_000 }]);
  assert.equal(b.state().measurements, 1, 'the cancelled 5000 ms timer does not measure again');
  b.advance(10_000);
  assert.equal(b.state().measurements, 1);
});

test('scd41 measure_single_shot waited out is plain: data at 5000 ms, nothing unmodeled', async () => {
  const b = await bench({ type: 'scd41', pins: { sda: 'SDA', scl: 'SCL' }, co2: 900 });
  b.advance(1000);
  assert.ok(b.write(0x62, [0x21, 0x9d]));
  b.advance(4_999_999);
  assert.equal(b.state().dataReady, false);
  b.advance(1);
  assert.equal(b.state().dataReady, true);
  assert.ok(b.write(0x62, [0xec, 0x05]));
  b.advance(1000);
  assert.deepEqual(b.read(0x62, 3), scdWord(900));
  assert.equal(b.state().unmodeled, 0);
});
