/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、世界装配与 devices/described 的引擎和描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归：描述文件驱动的 I2C 传感器引擎——SHT3x（命令/应答 + CRC、单次/延展/周期/Fetch/Break、状态寄存器、软复位、nRESET）、
 *           BH1750（一字节操作码、积分窗口、MTreg、单次后掉电、L 量化）、TMP102（寄存器指针、12/13 位补码、饱和、按字节更新的配置、关断与单次、AL 比较器），
 *           通用 i2c-sensor 内联描述文件（小端多字节、可写位、自动递增、坏描述文件与越界取值在固件启动前失败），以及内置描述文件是纯数据。
 * [POS]: test/sim 的描述文件引擎证据，npm test 必跑；预期值按各自数据手册的公式与例题独立算出（CRC 例题、表 6-2 例值），不从模型输出回填。
 *        迁移前后逐值一致的证据：迁移时用旧的手写实现与新描述文件在同一随机脚本下逐步比对（总线应答、读出字节、state、事件），真实库读数见 models.firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { simDescriptors } from '../../src/index.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(devices, { edges = true } = {}) {
  let t = 0;
  const caps = ['gpio-out', 'gpio-in', 'timed-read', 'i2c', ...(edges ? ['edges'] : [])];
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const bus = port.i2c[0];
  return {
    port, w, events, bus,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    state: (id = 'd') => w.report()[id].state,
    send(s) { w.send(s); w.pump(); },
    write(addr, bytes) { bus.start(); const ack = bus.connect(addr, true); const acks = bytes.map((b) => bus.write(b)); bus.stop(); return ack && acks.every(Boolean); },
    read(addr, n) { bus.start(); if (!bus.connect(addr, false)) { bus.stop(); return null; } const out = Array.from({ length: n }, (_, i) => bus.read(i < n - 1)); bus.stop(); return out; },
    readReg(addr, reg, n) { bus.start(); bus.connect(addr, true); bus.write(reg); bus.start(); bus.connect(addr, false); const out = Array.from({ length: n }, (_, i) => bus.read(i < n - 1)); bus.stop(); return out; },
  };
}

/* Sensirion CRC-8：多项式 0x31、初值 0xFF（SHT3x 表 20） */
function crc8(bytes) {
  let crc = 0xff;
  for (const b of bytes) { crc ^= b; for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x31) & 0xff : (crc << 1) & 0xff; }
  return crc;
}
const word = (v) => [v >> 8, v & 0xff, crc8([v >> 8, v & 0xff])];

/* ================================ SHT3x ================================ */
const sht = (pins = {}) => world([{ id: 'd', type: 'sht3x', pins: { sda: 'SDA', scl: 'SCL', ...pins }, temperature: 23.45, humidity: 41.7 }]);
/* 4.13 节：S_T = (T + 45) / 175 × 65535，S_RH = RH / 100 × 65535 */
const ST = (t) => Math.round(((t + 45) / 175) * 65535);
const SRH = (h) => Math.round((h / 100) * 65535);

test('sht3x CRC follows the datasheet example (0xBEEF → 0x92)', () => {
  assert.equal(crc8([0xbe, 0xef]), 0x92);
});

test('sht3x single shot without stretching NACKs the read header until the measurement is done', async () => {
  const s = await sht();
  s.advance(1000);
  assert.ok(s.write(0x44, [0x24, 0x00]));
  assert.equal(s.read(0x44, 6), null, 'no data before 15 ms');
  s.advance(14_999);
  assert.equal(s.read(0x44, 6), null);
  s.advance(1);
  assert.deepEqual(s.read(0x44, 6), [...word(ST(23.45)), ...word(SRH(41.7))]);
  assert.equal(s.read(0x44, 6), null, 'a single-shot result is read once');
  assert.deepEqual(s.events.map((e) => e.data), [{ temperature: 23.45, humidity: 41.7, reads: 1 }]);
});

test('sht3x clock stretching answers an early read header with the finished measurement', async () => {
  const s = await sht();
  s.advance(1000);
  s.write(0x44, [0x2c, 0x06]);
  assert.equal(s.state().measuring, true);
  assert.deepEqual(s.read(0x44, 3), word(ST(23.45)));
  assert.equal(s.state().measuring, false);
  assert.deepEqual(s.state().raw, { temperature: ST(23.45), humidity: SRH(41.7) });
});

test('sht3x periodic mode fills the fetch buffer on its grid; Break stops it and refuses commands for 1 ms', async () => {
  const s = await sht();
  s.advance(1000);
  s.write(0x44, [0x21, 0x30]); // 1 mps, high repeatability
  assert.deepEqual([s.state().mode, s.state().mps], ['periodic', 1]);
  s.write(0x44, [0xe0, 0x00]);
  assert.equal(s.read(0x44, 6), null, 'nothing to fetch before the first measurement');
  s.advance(15_000);
  s.send({ device: 'd', action: 'set', temperature: -10 });
  s.write(0x44, [0xe0, 0x00]);
  assert.deepEqual(s.read(0x44, 3), word(ST(23.45)), 'the first measurement finished before the set');
  s.write(0x44, [0xe0, 0x00]);
  assert.equal(s.read(0x44, 3), null, 'fetch empties the buffer');
  s.advance(1_000_000);
  s.write(0x44, [0xe0, 0x00]);
  assert.deepEqual(s.read(0x44, 3), word(ST(-10)));
  s.write(0x44, [0x30, 0x93]);
  assert.deepEqual([s.state().mode, s.state().mps], ['single', null]);
  s.write(0x44, [0x30, 0x6d]); // heater on, inside the 1 ms after Break: dropped
  assert.equal(s.state().heater, false);
  s.advance(1000);
  s.write(0x44, [0x30, 0x6d]);
  assert.equal(s.state().heater, true);
});

test('sht3x status register: reset value, heater, failed command, clear and soft reset', async () => {
  const s = await sht();
  s.advance(1000);
  const status = () => { s.write(0x44, [0xf3, 0x2d]); return s.read(0x44, 3); };
  assert.deepEqual(status(), word(0x8010));
  s.write(0x44, [0x30, 0x6d]);
  assert.deepEqual(status(), word(0xa010));
  s.write(0x44, [0x12, 0x34]);
  assert.deepEqual(status(), word(0xa012), 'unknown command sets bit 1; reading the status keeps it');
  s.write(0x44, [0x30, 0x41]);
  assert.deepEqual(status(), word(0x2000), 'clear status clears 15, 11, 10, 4 and the next command clears bit 1');
  s.write(0x44, [0x30, 0xa2]);
  assert.equal(s.state().status, 0x8010);
  s.write(0x44, [0xf3, 0x2d]);
  assert.equal(s.read(0x44, 3), null, 'commands are dropped for 1.5 ms after a soft reset');
});

test('sht3x nRESET held low NACKs every header and releases into tPU', async () => {
  const s = await sht({ rst: 'RST' });
  s.advance(1000);
  s.port.driver('RST', 0, null);
  s.advance(1);
  assert.equal(s.state().resetHeld, true);
  assert.equal(s.write(0x44, [0x2c, 0x06]), false);
  s.port.driver('RST', 1, null);
  assert.equal(s.state().resetHeld, false);
  s.write(0x44, [0x2c, 0x06]);
  assert.equal(s.read(0x44, 3), null, 'the command arrived inside tPU after release');
  s.advance(1000);
  s.write(0x44, [0x2c, 0x06]);
  assert.deepEqual(s.read(0x44, 3), word(ST(23.45)));
});

test('sht3x set is checked against the parameter range before the run', async () => {
  await assert.rejects(loadCircuit({
    devices: [{ id: 'd', type: 'sht3x', pins: { sda: 'SDA', scl: 'SCL' } }],
    stimuli: [{ at: 10, device: 'd', action: 'set', humidity: 120 }],
  }), (e) => e.code === 'SIM_CIRCUIT_INVALID' && /humidity = 120 is outside 0\.\.100/.test(e.message));
  await assert.rejects(loadCircuit({ devices: [{ id: 'd', type: 'sht3x', pins: { sda: 'SDA', scl: 'SCL' }, address: '0x46' }] }), /0x44 \(ADDR low\)/);
});

/* ================================ BH1750 ================================ */
const bh = (extra = {}) => world([{ id: 'd', type: 'bh1750', pins: { sda: 'SDA', scl: 'SCL' }, lux: 321.5, ...extra }]);

test('bh1750 powers up asleep with data 0 and refuses data reset while powered down', async () => {
  const s = await bh();
  assert.deepEqual(s.read(0x23, 2), [0, 0]);
  s.write(0x23, [0x07]);
  assert.equal(s.state().ignored, 1);
  s.write(0x23, [0x01]);
  s.write(0x23, [0x07]);
  assert.equal(s.state().ignored, 1);
  assert.equal(s.state().poweredDown, false);
});

test('bh1750 continuous H integrates the window: counts = floor(mean lux × 1.2 × MTreg/69)', async () => {
  const s = await bh();
  s.write(0x23, [0x10]);
  s.advance(119_999);
  assert.deepEqual(s.read(0x23, 2), [0, 0], 'no result before 120 ms');
  s.advance(1);
  const counts = Math.floor(321.5 * 1.2);
  assert.deepEqual(s.read(0x23, 2), [counts >> 8, counts & 0xff]);
  /* 下一个窗口：前 60 ms 是 321.5 lx，后 60 ms 是 1000 lx */
  s.advance(60_000);
  s.send({ device: 'd', action: 'set', lux: 1000 });
  s.advance(60_000);
  const mean = Math.floor(((321.5 + 1000) / 2) * 1.2);
  assert.equal(s.state().raw, mean);
  assert.deepEqual(s.events.at(-1).data, { lux: 321.5, raw: counts, mode: 'H', mtreg: 69, reads: 2 });
});

test('bh1750 MTreg scales time and sensitivity; one-time H2 powers down; L quantizes to 4 counts', async () => {
  const s = await bh();
  s.write(0x23, [0x44]); s.write(0x23, [0x6a]); // MTreg = 138
  assert.equal(s.state().mtreg, 138);
  s.write(0x23, [0x20]);
  s.advance(239_999);
  assert.equal(s.state().measuring, true);
  s.advance(1);
  assert.equal(s.state().raw, Math.floor(321.5 * 1.2 * 138 / 69));
  assert.equal(s.state().poweredDown, true);
  s.write(0x23, [0x42]); s.write(0x23, [0x65]); // MTreg = 69
  s.write(0x23, [0x21]);
  s.advance(120_000);
  assert.equal(s.state().raw, Math.floor(321.5 * 1.2 * 2));
  s.write(0x23, [0x23]);
  s.advance(16_000);
  assert.equal(s.state().raw, Math.floor(321.5 * 1.2 / 4) * 4);
  s.send({ device: 'd', action: 'set', lux: 1e6 });
  s.write(0x23, [0x20]);
  s.advance(120_000);
  assert.equal(s.state().raw, 65535, 'saturates at full scale');
});

/* ================================ TMP102 ================================ */
const tmp = (extra = {}) => world([{ id: 'd', type: 'tmp102', pins: { sda: 'SDA', scl: 'SCL' }, temperature: 25, ...extra }]);

test('tmp102 reads 0 °C until the first 10 ms conversion, then 12-bit left-justified two’s complement', async () => {
  const s = await tmp();
  assert.deepEqual(s.readReg(0x48, 0x00, 2), [0x00, 0x00]);
  s.advance(10_000);
  assert.deepEqual(s.read(0x48, 2), [0x19, 0x00], '25 °C = 400 LSB = 190h (pointer kept from the last write)');
  assert.deepEqual(s.readReg(0x48, 0x01, 2), [0x60, 0xa0], 'configuration power-up value 60A0h');
  s.write(0x48, [0x00]);
  s.send({ device: 'd', action: 'set', temperature: -25 });
  s.advance(250_000);
  assert.deepEqual(s.read(0x48, 2), [0xe7, 0x00], 'Table 6-2: −25 °C = E70h');
  s.send({ device: 'd', action: 'set', temperature: 150 });
  s.advance(250_000);
  assert.deepEqual(s.read(0x48, 2), [0x7f, 0xf0], 'normal mode saturates at 7FFh');
});

test('tmp102 extended mode: 13 bits with D0 = 1; limit registers keep their power-up values', async () => {
  const s = await tmp({ temperature: 150 });
  s.write(0x48, [0x01, 0x60, 0xb0]); // EM = 1
  s.advance(250_000);
  assert.deepEqual(s.readReg(0x48, 0x00, 2), [0x4b, 0x01], '150 °C = 2400 LSB = 960h, 13-bit left-justified, D0 = 1');
  assert.deepEqual(s.readReg(0x48, 0x02, 2), [0x4b, 0x00]);
  assert.deepEqual(s.readReg(0x48, 0x03, 2), [0x50, 0x00]);
});

test('tmp102 conversion rate, shutdown after the current conversion, one-shot OS and byte-wise config writes', async () => {
  const s = await tmp();
  s.advance(10_000);
  assert.equal(s.state().measurements, 1);
  s.write(0x48, [0x01, 0x60, 0x60]); // CR = 01 (1 Hz) from the next sleep
  s.advance(250_000);
  assert.equal(s.state().measurements, 2, 'the sleep already running keeps the 4 Hz period');
  s.advance(990_000 + 10_000);
  assert.equal(s.state().measurements, 3);
  s.write(0x48, [0x01, 0x61]); // only byte 1: SD = 1, while sleeping → shut down now
  assert.equal(s.state().shutdown, true);
  assert.deepEqual(s.readReg(0x48, 0x01, 2), [0xe1, 0x60], 'OS reads 1 in shutdown, byte 2 kept (CR = 01)');
  s.advance(2_000_000);
  assert.equal(s.state().measurements, 3);
  s.send({ device: 'd', action: 'set', temperature: 50 });
  s.write(0x48, [0x01, 0xe1]); // OS = 1 starts one conversion
  assert.deepEqual(s.readReg(0x48, 0x01, 1), [0x61], 'OS reads 0 while converting');
  s.advance(10_000);
  assert.deepEqual(s.readReg(0x48, 0x00, 2), [0x32, 0x00], '50 °C = 320h');
  assert.equal(s.state().converting, false);
  s.write(0x48, [0x01, 0x60]); // SD = 0: continuous again
  assert.equal(s.state().converting, true);
});

test('tmp102 AL follows the comparator with the fault queue; POL inverts it', async () => {
  const s = await tmp();
  s.write(0x48, [0x01, 0x68, 0xa0]); // F1F0 = 01: two consecutive faults
  s.write(0x48, [0x03, 0x1e, 0x00]); // THIGH = 30 °C
  s.write(0x48, [0x02, 0x1c, 0x00]); // TLOW = 28 °C
  s.send({ device: 'd', action: 'set', temperature: 31 });
  s.advance(10_000);
  assert.equal(s.readReg(0x48, 0x01, 2)[1] & 0x20, 0x20, 'one fault is not enough');
  s.advance(250_000);
  assert.equal(s.readReg(0x48, 0x01, 2)[1] & 0x20, 0, 'two faults: AL reads 0');
  s.write(0x48, [0x01, 0x6c]); // POL = 1
  assert.equal(s.readReg(0x48, 0x01, 2)[1] & 0x20, 0x20);
  s.send({ device: 'd', action: 'set', temperature: 20 });
  s.advance(500_000);
  assert.equal(s.state().alert, false);
});

/* ================================ i2c-sensor 内联描述文件 ================================ */
/* HOST_CONTRACT §9.1：命令表里没有的码、寄存器表里没有的地址是 unmodeled（模型不知道真片会怎样），手册定义了反应的才是 ignored */
test('unknown commands count as unmodeled with an event unless the descriptor declares the datasheet reaction', async () => {
  const s = await world([{ id: 'd', type: 'sht4x', pins: { sda: 'SDA', scl: 'SCL' } }]);
  s.advance(1000);
  assert.ok(s.write(0x44, [0x55]));
  s.advance(20_000);
  assert.equal(s.read(0x44, 6), null, 'nothing to read: the unknown command did nothing');
  assert.deepEqual([s.state().unmodeled, s.state().ignored], [1, 0]);
  assert.deepEqual(s.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data), [{ reason: 'command not in the datasheet command table', command: 0x55 }]);
  // SHT3x defines the reaction (status bit 1 "last command not processed"): that is modelled behaviour, not unmodeled
  const t = await sht();
  t.advance(2000);
  t.write(0x44, [0x12, 0x34]);
  assert.deepEqual([t.state().unmodeled, t.state().status & 0x0002], [0, 0x0002]);
});

/* 测试夹具：小端多字节、可写位、自动递增；不是任何真实芯片 */
const FIXTURE = {
  type: 'fixture-regs', datasheet: [{ name: 'test fixture (not a real chip)', version: '1', sections: ['n/a'] }],
  address: { default: '0x30' }, quantities: { pressure: { min: 0, max: 2000, default: 1000, unit: 'hPa' } },
  registers: { id: { reset: '0xa5' }, ctrl: { reset: 0 }, data: { reset: 0 } },
  protocol: 'register', pointer: { bytes: 1, increment: 'next' },
  map: [
    { at: '0x0f', register: 'id', access: 'r' },
    { at: '0x10', register: 'ctrl', writable: '0x0f' },
    { at: '0x11', register: 'data', bytes: 3, order: 'le', access: 'r', read: ['q.pressure', ['mul', 4096], ['round']] },
  ],
};

test('register descriptors count writes and reads of addresses outside the register map as unmodeled', async () => {
  const s = await world([{ id: 'd', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor: FIXTURE }]);
  s.write(0x30, [0x20, 0x55]);
  assert.deepEqual(s.readReg(0x30, 0x21, 1), [0xff]);
  assert.deepEqual([s.state().unmodeled, s.state().ignored], [2, 0]);
  assert.deepEqual(s.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.register), [0x20, 0x21]);
});

test('pointer.unmappedRead "fill": reads outside the map give fill without unmodeled; writes there still count', async () => {
  const descriptor = { ...FIXTURE, pointer: { ...FIXTURE.pointer, unmappedRead: 'fill' } };
  const s = await world([{ id: 'd', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor }]);
  assert.deepEqual(s.readReg(0x30, 0x21, 1), [0xff]);
  assert.equal(s.state().unmodeled, 0, 'the datasheet defines the read');
  s.write(0x30, [0x20, 0x55]);
  assert.equal(s.state().unmodeled, 1, 'a write outside the map is still not defined');
  await assert.rejects(world([{ id: 'd', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor: { ...FIXTURE, pointer: { ...FIXTURE.pointer, unmappedRead: 'zero' } } }]),
    /pointer\.unmappedRead/);
});

test('i2c-sensor runs an inline register descriptor: read-only id, writable bits, little-endian data, auto-increment', async () => {
  const s = await world([{ id: 'd', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor: FIXTURE, values: { pressure: 1013.25 } }]);
  const raw = Math.round(1013.25 * 4096);
  assert.deepEqual(s.readReg(0x30, 0x0f, 5), [0xa5, 0x00, raw & 0xff, (raw >> 8) & 0xff, raw >> 16]);
  s.write(0x30, [0x10, 0xff]);
  assert.equal(s.state().ctrl, 0x0f);
  s.write(0x30, [0x0f, 0x00]);
  assert.equal(s.state().id, 0xa5);
  assert.equal(s.state().ignored, 1);
});

test('i2c-sensor runs a built-in descriptor inlined as JSON exactly like the built-in type', async () => {
  const descriptor = JSON.parse(JSON.stringify(DESCRIPTORS.tmp102));
  const s = await world([
    { id: 'a', type: 'tmp102', pins: { sda: 'SDA', scl: 'SCL' }, temperature: -25 },
    { id: 'b', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor, address: '0x49', values: { temperature: -25 } },
  ]);
  s.advance(10_000);
  assert.deepEqual(s.readReg(0x49, 0x00, 2), s.readReg(0x48, 0x00, 2));
  assert.deepEqual(s.state('b'), s.state('a'));
});

test('i2c-sensor rejects bad descriptors and values before the firmware starts', async () => {
  const bad = (descriptor, extra = {}) => loadCircuit({ devices: [{ id: 'd', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor, ...extra }] });
  await assert.rejects(bad({ ...FIXTURE, datasheet: [] }), (e) => e.code === 'SIM_CIRCUIT_INVALID' && /datasheet/.test(e.message));
  await assert.rejects(bad({ ...FIXTURE, map: [{ at: 1, register: 'data', read: ['q.nope', ['mul', 2]] }] }), /unknown reference "q.nope"/);
  await assert.rejects(bad({ ...FIXTURE, map: [{ at: 1, register: 'data', read: ['q.pressure', ['cube', 2]] }] }), /not a \[operator/);
  await assert.rejects(bad(FIXTURE, { values: { pressure: 5000 } }), /values.pressure = 5000 is outside 0..2000/);
  await assert.rejects(bad(FIXTURE, { address: '0x31' }), /address 0x31/);
  await assert.rejects(loadCircuit({
    devices: [{ id: 'd', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor: FIXTURE }],
    stimuli: [{ at: 1, device: 'd', action: 'set', pressure: -1 }],
  }), /pressure = -1 is outside 0..2000 hPa/);
});

test('built-in descriptors are pure data that compile without problems and cite a datasheet', () => {
  for (const [type, d] of Object.entries(DESCRIPTORS)) {
    assert.deepEqual(JSON.parse(JSON.stringify(d)), d, `${type} survives a JSON round trip`);
    assert.deepEqual(compileDescriptor(d).problems, [], type);
    assert.ok(d.datasheet[0].name && d.datasheet[0].version && d.datasheet[0].sections.length, type);
    assert.ok(describeDevices().some((x) => x.type === type), type);
  }
  const copy = simDescriptors();
  assert.deepEqual(copy, DESCRIPTORS);
  copy.sht3x.quantities.temperature.max = 0;
  assert.equal(DESCRIPTORS.sht3x.quantities.temperature.max, 125, 'simDescriptors hands out copies');
});
