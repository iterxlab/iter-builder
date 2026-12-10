/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、世界装配与 devices/described 的引擎、adxl345 描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归：描述文件引擎的 SPI 寄存器协议——同一份 adxl345 描述文件经 I2C 与四线 SPI 对同一寄存器脚本给出相同的读出与 state；
 *           头字节的读写位 / 突发位 / 地址位按描述文件声明解释；头字节与写数据期间不驱动 MISO；没有突发位的多余字节、与手册不符的 SPI 模式计 unmodeled；
 *           DATA_FORMAT 的 SPI 位（3 线模式）与没接 miso 时 MISO 不驱动；描述文件里 SPI 声明的形状问题在编译时列出。
 * [POS]: test/sim 的描述文件 SPI 证据，npm test 必跑；预期值按 ADXL345 Rev. G 的 SPI 节与图 37–39、寄存器表独立写出，不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(devices) {
  let t = 0;
  const caps = ['gpio-out', 'gpio-in', 'timed-read', 'i2c', 'spi', 'edges'];
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const i2c = port.i2c[0];
  const spi = port.spiBus('S', 'M');
  const select = (on) => port.driver('C', on ? 0 : 1, null);
  select(false);
  return {
    events,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    state: (id) => w.report()[id].state,
    send(s) { w.send(s); w.pump(); },
    /* I2C：写指针 + 数据；写指针后重复起始读 n 个字节 */
    i2cWrite(reg, bytes) { i2c.start(); i2c.connect(0x53, true); i2c.write(reg); for (const b of bytes) i2c.write(b); i2c.stop(); },
    i2cRead(reg, n) {
      i2c.start(); i2c.connect(0x53, true); i2c.write(reg); i2c.start(); i2c.connect(0x53, false);
      const out = Array.from({ length: n }, (_, i) => i2c.read(i < n - 1)); i2c.stop(); return out;
    },
    /* SPI：一次片选里的全部字节，返回 MISO（模式缺省 3，即 MCU 按手册配置） */
    txn(bytes, mode = 3) { select(true); const back = bytes.map((b) => spi.transfer(b, { mode, duplex: true })); select(false); return back; },
  };
}

const I2C = { id: 'i2c', type: 'adxl345', pins: { sda: 'SDA', scl: 'SCL' } };
const SPI = (extra = {}) => ({ id: 'spi', type: 'adxl345-spi', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' }, ...extra });
const R = 0x80; const MB = 0x40;

test('adxl345-spi is in the catalog with SPI pins, no address and the same inputs and observations as adxl345', () => {
  const all = describeDevices();
  const i2c = all.find((d) => d.type === 'adxl345'); const spi = all.find((d) => d.type === 'adxl345-spi');
  assert.ok(spi, 'adxl345-spi is registered');
  assert.deepEqual(spi.needs, ['spi', 'gpio-in', 'gpio-out']);
  assert.deepEqual(spi.pins, ['mosi', 'sck', 'cs']);
  assert.deepEqual(spi.optionalPins, ['miso', 'int', 'int2']);
  assert.deepEqual(i2c.optionalPins, ['int', 'int2']);
  assert.equal(Object.hasOwn(spi.params ?? {}, 'address'), false);
  assert.deepEqual(spi.setParams, i2c.setParams);
  assert.deepEqual(spi.observations, i2c.observations);
});

test('one descriptor, two buses: the same register script reads the same bytes and leaves the same state over I2C and SPI', async () => {
  const w = await world([{ ...I2C, x: -10, y: 3, z: 0.5 }, SPI({ x: -10, y: 3, z: 0.5 })]);
  const script = [
    ['read', 0x00, 1], ['read', 0x2c, 1], ['read', 0x30, 1],
    ['write', 0x31, [0x0b]], ['write', 0x2c, [0x0a]], ['write', 0x2d, [0x08]], ['advance', 11_100],
    ['read', 0x30, 1], ['read', 0x32, 6], ['read', 0x30, 1], ['advance', 20_000], ['read', 0x30, 1],
    ['write', 0x1e, [0x10, 0xf0, 0x40]], ['read', 0x1e, 3], ['advance', 10_000], ['read', 0x32, 6],
    ['write', 0x2d, [0x00]], ['read', 0x2d, 1],
  ];
  const viaI2c = []; const viaSpi = [];
  for (const [op, reg, arg] of script) {
    if (op === 'advance') { w.advance(reg); continue; }
    if (op === 'write') {
      w.i2cWrite(reg, arg);
      w.txn([(arg.length > 1 ? MB : 0) | reg, ...arg]);
      continue;
    }
    viaI2c.push(w.i2cRead(reg, arg));
    viaSpi.push(w.txn([R | (arg > 1 ? MB : 0) | reg, ...Array(arg).fill(0)]).slice(1));
  }
  assert.deepEqual(viaSpi, viaI2c);
  const le = (v) => [(v + 65536) & 0xff, ((v + 65536) >> 8) & 0xff];
  assert.deepEqual(viaSpi.slice(0, 3), [[0xe5], [0x0a], [0x02]], 'Table 19 reset values');
  assert.deepEqual(viaSpi[4], [...le(-2560), ...le(768), ...le(128)], 'full resolution ±16 g: 256 LSB/g');
  assert.deepEqual(viaSpi[6], [0x83], 'new data over unread data sets Overrun');
  assert.deepEqual(viaSpi[7], [0x10, 0xf0, 0x40], 'MB = 1 writes and reads consecutive registers');
  assert.deepEqual(w.state('spi'), w.state('i2c'));
  assert.equal(w.state('spi').unmodeled, 0);
});

test('adxl345-spi: SDO is X (not driven) during the header and during writes; reads drive it only with miso wired', async () => {
  const w = await world([SPI()]);
  assert.deepEqual(w.txn([R | 0x00, 0x00]), [0xff, 0xe5], 'header byte: bus idle; data byte: DEVID');
  assert.deepEqual(w.txn([0x2c, 0x0f]), [0xff, 0xff], 'a write never drives SDO');
  assert.deepEqual(w.txn([R | 0x2c, 0x00]), [0xff, 0x0f]);
  const quiet = await world([{ id: 'spi', type: 'adxl345-spi', pins: { mosi: 'M', sck: 'S', cs: 'C' } }]);
  assert.deepEqual(quiet.txn([R | 0x00, 0x00]), [0xff, 0xff], 'without miso the firmware cannot read the chip');
});

test('adxl345-spi: without MB only the addressed register moves; later clocks are unmodeled and change nothing', async () => {
  const w = await world([SPI()]);
  assert.deepEqual(w.txn([R | 0x2c, 0x00, 0x00]), [0xff, 0x0a, 0xff]);
  w.txn([0x1e, 0x11, 0x22]);
  assert.deepEqual(w.txn([R | MB | 0x1e, 0, 0]).slice(1), [0x11, 0x00], 'OFSY was not written');
  const s = w.state('spi');
  assert.equal(s.unmodeled, 2);
  assert.equal(s.writes, 1);
  assert.deepEqual(w.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.reason),
    Array(2).fill('data bytes beyond the addressed register without the burst bit'));
});

test('adxl345-spi: a transaction in another SPI mode is not taken; an engine that does not know the mode is', async () => {
  const w = await world([SPI()]);
  assert.deepEqual(w.txn([0x2d, 0x08], 0), [0xff, 0xff]);
  assert.deepEqual([w.state('spi').powerCtl, w.state('spi').writes, w.state('spi').unmodeled], [0, 0, 1], 'one unmodeled per transaction');
  assert.equal(w.events.find((e) => e.kind === 'unmodeled').data.reason, 'SPI mode 0; the datasheet mode is 3');
  assert.deepEqual(w.txn([R | 0x00, 0x00], null), [0xff, 0xe5]);
});

test('adxl345-spi: the SPI bit (DATA_FORMAT D6) selects 3-wire mode, so SDO stops driving; the read still happens in the chip', async () => {
  const w = await world([SPI()]);
  w.txn([0x2d, 0x08]); w.advance(11_100);
  w.txn([0x31, 0x40]);
  assert.deepEqual(w.txn([R | 0x30, 0x00]), [0xff, 0xff]);
  assert.deepEqual(w.txn([R | MB | 0x32, 0, 0, 0, 0, 0, 0]), Array(7).fill(0xff));
  w.txn([0x31, 0x00]);
  assert.deepEqual(w.txn([R | 0x30, 0x00]), [0xff, 0x02], 'reading the data registers cleared DATA_READY even though SDO was silent');
});

test('adxl345-spi: power loss ends the transaction; CS low again starts a new header', async () => {
  const w = await world([SPI()]);
  w.txn([R | 0x00]);
  assert.deepEqual(w.txn([R | 0x00, 0x00]), [0xff, 0xe5]);
  w.send({ device: 'spi', power: false }); w.send({ device: 'spi', power: true });
  assert.deepEqual(w.txn([R | 0x2c, 0x00]), [0xff, 0x0a]);
});

test('compileDescriptor lists SPI declaration problems before the firmware starts', () => {
  const base = DESCRIPTORS.adxl345;
  const problems = (spi, extra = {}) => compileDescriptor({ ...base, ...extra, spi }).problems;
  assert.deepEqual(problems(base.spi), []);
  assert.match(problems({ ...base.spi, mode: 4 }).join(), /spi\.mode/);
  assert.match(problems({ ...base.spi, header: { ...base.spi.header, burst: { mask: 0xc0, match: 0x40 } } }).join(), /overlap/);
  assert.match(problems({ ...base.spi, header: { ...base.spi.header, read: { mask: 0x80, match: 0x81 } } }).join(), /match inside mask/);
  assert.match(problems({ ...base.spi, header: { ...base.spi.header, address: { mask: 0x3f, shift: 8 } } }).join(), /address/);
  assert.match(problems({ mode: 3 }).join(), /spi must be/);
  assert.match(problems(base.spi, { nack: { read: false } }).join(), /nack/);
  const pointerMap = base.map.map((m) => (m.at === 0x2c ? { ...m, onPointer: [{ reg: 'ready', set: 0 }] } : m));
  assert.match(problems(base.spi, { map: pointerMap }).join(), /onPointer/);
  assert.match(problems(base.spi, { pointer: { bytes: 2, increment: 'next' } }).join(), /pointer\.bytes must be 1/);
  assert.match(compileDescriptor({ ...DESCRIPTORS.sht3x, spi: base.spi }).problems.join(), /register-protocol/);
});
