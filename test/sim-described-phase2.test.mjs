/**
 * [INPUT]: 依赖 src/sim/devices/described 的 engine/index/ms5xxx、src/sim/devices/phase2-spi-companions、
 *          src/sim/devices/input/bmp388（bmp388Compensate）、src/sim/devices/index（DEVICE_TYPES）与 sim/world 离线世界装配。
 * [OUTPUT]: Phase 2B 全项离线回归：
 *           1. described 引擎 5 项新能力：spi-sensor 内联、spi.addrBytes=2（大端/小端）、spi.statusByte、i2c.pec=true（SMBus CRC-8）、readLenFrom 与 gatePin（含非法形状拒绝）；
 *           2. 新增内置描述文件：nsht30、icm20948 与 icm20948-spi（4-Bank REG_BANK_SEL + 9 轴/AK09916 磁力计）；
 *           3. 5 颗 I2C→SPI 伴生模型：bmp388-spi、ens160-spi、lis3dh-spi（LIS3DH/LIS2DH12）、mpu6500-spi、ms5611-spi（与各自 I2C 模型逐字节对比）。
 * [POS]: test/ 根目录的 Phase 2B 传感器引擎与伴生 SPI 证据，不依赖固件工具链与网络。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { compileDescriptor, spiSensor as engineSpiSensor } from '../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS, spiSensor } from '../src/sim/devices/described/index.mjs';
import { crc4 } from '../src/sim/devices/described/ms5xxx.mjs';
import { DEVICE_TYPES } from '../src/sim/devices/index.mjs';
import { bmp388Compensate, BMP388_TRIM } from '../src/sim/devices/input/bmp388.mjs';
import {
  PHASE2_SPI_COMPANIONS,
  bmp388Spi,
  ens160Spi,
  lis3dhSpi,
  mpu6500Spi,
  ms5611Spi,
  spiSensor as companionSpiSensor,
} from '../src/sim/devices/phase2-spi-companions.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';
import { deviceIo } from './sim/fixtures/device-io.mjs';

const tempRegistered = [];
before(() => {
  for (const def of [spiSensor, ...PHASE2_SPI_COMPANIONS]) {
    if (!DEVICE_TYPES.has(def.type)) {
      DEVICE_TYPES.set(def.type, def);
      tempRegistered.push(def.type);
    }
  }
});
after(() => {
  for (const type of tempRegistered) DEVICE_TYPES.delete(type);
  tempRegistered.length = 0;
});

async function bench(devices) {
  let t = 0;
  const caps = ['gpio-out', 'gpio-in', 'timed-read', 'i2c', 'spi', 'edges'];
  const hw = {
    nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {},
    boot: () => {}, halt: () => {}, idleTo: () => {},
    i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const i2c = port.i2c[0];
  const spi = port.spiBus('S', 'M');
  const select = (on, pin = 'C') => port.driver(pin, on ? 0 : 1, null);
  select(false);
  const readN = (n) => Array.from({ length: n }, (_, i) => i2c.read(i < n - 1));
  return {
    port, events, w,
    now: () => t,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    state: (id = 'd') => w.report()[id].state,
    send(s) { w.send(s); w.pump(); },
    drivePin(pin, level) { port.driver(pin, level, null); },
    write(addr, bytes) {
      i2c.start();
      const ack = i2c.connect(addr, true);
      const acks = ack ? bytes.map((b) => i2c.write(b)) : [];
      i2c.stop();
      return ack && acks.every(Boolean);
    },
    writeDetail(addr, bytes) {
      i2c.start();
      const ack = i2c.connect(addr, true);
      const acks = ack ? bytes.map((b) => i2c.write(b)) : [];
      i2c.stop();
      return { ack, acks };
    },
    read(addr, n) {
      i2c.start();
      if (!i2c.connect(addr, false)) { i2c.stop(); return null; }
      const out = readN(n);
      i2c.stop();
      return out;
    },
    readReg(addr, reg, n) {
      i2c.start();
      if (!i2c.connect(addr, true)) { i2c.stop(); return null; }
      for (const b of [reg].flat()) if (!i2c.write(b)) { i2c.stop(); return null; }
      i2c.start();
      if (!i2c.connect(addr, false)) { i2c.stop(); return null; }
      const out = readN(n);
      i2c.stop();
      return out;
    },
    txn(bytes, mode = 0, csPin = 'C') {
      select(true, csPin);
      const back = bytes.map((b) => spi.transfer(b, { mode, duplex: true }));
      select(false, csPin);
      return back;
    },
  };
}

function smbusCrc8(bytes) {
  let crc = 0x00;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}

function sensirionCrc8(bytes) {
  let crc = 0xff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x31) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}

const I2C_PINS = { sda: 'SDA', scl: 'SCL' };
const SPI_PINS = { mosi: 'M', miso: 'I', sck: 'S', cs: 'C' };
const DS = [{ name: 'Phase 2B test fixture', version: '1.0', sections: ['protocol'] }];

/* ========================================================================== *
 *  1. spi-sensor 内联设备
 * ========================================================================== */
test('spiSensor is exported from engine, described/index and phase2-spi-companions with SPI metadata', () => {
  assert.strictEqual(spiSensor, engineSpiSensor);
  assert.strictEqual(spiSensor, companionSpiSensor);
  assert.equal(spiSensor.type, 'spi-sensor');
  assert.deepEqual(spiSensor.needs, ['spi']);
  assert.deepEqual(spiSensor.pins, ['mosi', 'sck', 'cs']);
  assert.deepEqual(spiSensor.optionalPins, ['miso', 'rst', 'gate']);
  assert.equal(spiSensor.setParamsFrom, 'descriptor');
  /* 纯 I2C 描述符传给全局目录扫描时，spiSensor 不抛异常而是返回空动态元数据 */
  assert.deepEqual(spiSensor.setParams({ descriptor: DESCRIPTORS.bh1750 }), {});
  assert.deepEqual(spiSensor.observations({ descriptor: DESCRIPTORS.bh1750 }), []);
  /* 带 spi（且不含 pins 驱动）的描述符可正确导出动态 setParams 与 observations */
  const { pins: _adxlPins, ...adxlJson } = JSON.parse(JSON.stringify(DESCRIPTORS.adxl345));
  assert.ok('x' in spiSensor.setParams({ descriptor: adxlJson }));
  assert.ok(spiSensor.observations({ descriptor: adxlJson }).some((o) => o.path === 'x'));
});

test('spi-sensor runs an inline JSON descriptor identically to the built-in -spi device', async () => {
  const { pins: _adxlPins, ...descriptor } = JSON.parse(JSON.stringify(DESCRIPTORS.adxl345));
  const s = await bench([
    { id: 'builtin', type: 'adxl345-spi', pins: { ...SPI_PINS, cs: 'C1' }, x: 1.5, y: -2.25, z: 0.75 },
    { id: 'inline', type: 'spi-sensor', pins: { ...SPI_PINS, cs: 'C2' }, descriptor, values: { x: 1.5, y: -2.25, z: 0.75 } },
  ]);
  s.port.driver('C1', 1, null);
  s.port.driver('C2', 1, null);
  for (const [id, cs] of [['builtin', 'C1'], ['inline', 'C2']]) {
    assert.deepEqual(s.txn([0x80 | 0x00, 0x00], 3, cs), [0xff, 0xe5], id);
    s.txn([0x31, 0x0b], 3, cs);
    s.txn([0x2d, 0x08], 3, cs);
  }
  s.advance(12_000);
  const a = s.txn([0xc0 | 0x32, 0, 0, 0, 0, 0, 0], 3, 'C1');
  const b = s.txn([0xc0 | 0x32, 0, 0, 0, 0, 0, 0], 3, 'C2');
  assert.deepEqual(b, a);
  s.send({ device: 'builtin', action: 'set', x: -3.5 });
  s.send({ device: 'inline', action: 'set', x: -3.5 });
  s.advance(12_000);
  assert.deepEqual(s.txn([0xc0 | 0x32, 0, 0, 0, 0, 0, 0], 3, 'C2'), s.txn([0xc0 | 0x32, 0, 0, 0, 0, 0, 0], 3, 'C1'));
  assert.deepEqual(s.state('inline'), s.state('builtin'));
});

test('spi-sensor rejects descriptors without spi, bad expressions, bad pins or out-of-range values', async () => {
  const { pins: _adxlPins, ...adxlInline } = JSON.parse(JSON.stringify(DESCRIPTORS.adxl345));
  const bad = (descriptor, extra = {}) => loadCircuit({ devices: [{ id: 'd', type: 'spi-sensor', pins: SPI_PINS, descriptor, ...extra }] });
  await assert.rejects(bad(DESCRIPTORS.bh1750), (e) => e.code === 'SIM_CIRCUIT_INVALID' && /must declare an spi section/.test(e.message));
  await assert.rejects(bad(DESCRIPTORS.adxl345), /pin-driving descriptors must be registered as a built-in device/);
  await assert.rejects(bad(adxlInline, { values: { x: 999 } }), /values\.x = 999 is outside/);
  await assert.rejects(bad({ ...adxlInline, resetPin: { pin: 'nreset', active: 0 } }), /names its reset pin "rst"/);
  await assert.rejects(bad({ ...adxlInline, gatePin: { pin: 'en', activeLevel: 1 } }), /names its gate pin "gate"/);
});

/* ========================================================================== *
 *  2. 2 字节 SPI 地址头（spi.addrBytes: 2, 大端 / 小端）
 * ========================================================================== */
const SPI_ADDR2_BE = {
  type: 'fixture-spi16-be', datasheet: DS,
  quantities: { value: { min: 0, max: 65535, default: 0x1234 } },
  registers: { r0: { reset: 0xaa }, r1: { reset: 0x55 }, r2: { reset: 0x00 } },
  protocol: 'register',
  pointer: { bytes: 2, increment: 'next' },
  spi: {
    mode: 0,
    addrBytes: 2,
    addrOrder: 'be',
    header: { read: { mask: 0x8000, match: 0x8000 }, burst: 'always', address: { mask: 0x7fff } },
  },
  map: [
    { at: 0x0123, register: 'r0', access: 'rw' },
    { at: 0x0124, register: 'r1', access: 'rw' },
    { at: 0x0345, register: 'r2', bytes: 2, order: 'be', access: 'r', read: 'q.value' },
  ],
};

const SPI_ADDR2_LE = {
  ...SPI_ADDR2_BE,
  type: 'fixture-spi16-le',
  spi: {
    ...SPI_ADDR2_BE.spi,
    addrOrder: 'le',
  },
};

test('spi.addrBytes=2 supports 16-bit big-endian and little-endian headers with R/W and burst', async () => {
  const sBe = await bench([{ id: 'd', type: 'spi-sensor', pins: SPI_PINS, descriptor: SPI_ADDR2_BE, values: { value: 0xbeef } }]);
  /* 读 0x0123..0x0124：头 = 0x8123 → [0x81, 0x23] */
  assert.deepEqual(sBe.txn([0x81, 0x23, 0, 0]), [0xff, 0xff, 0xaa, 0x55]);
  /* 写 0x0123..0x0124：头 = 0x0123 → [0x01, 0x23] */
  assert.deepEqual(sBe.txn([0x01, 0x23, 0x11, 0x22]), [0xff, 0xff, 0xff, 0xff]);
  assert.deepEqual(sBe.txn([0x81, 0x23, 0, 0]), [0xff, 0xff, 0x11, 0x22]);
  /* 读 0x0345（2 字节大端）：头 = 0x8345 → [0x83, 0x45] */
  assert.deepEqual(sBe.txn([0x83, 0x45, 0, 0]), [0xff, 0xff, 0xbe, 0xef]);
  assert.equal(sBe.state().unmodeled, 0);

  /* 小端头：0x8123 线上为 [0x23, 0x81]，写 0x0123 线上为 [0x23, 0x01] */
  const sLe = await bench([{ id: 'd', type: 'spi-sensor', pins: SPI_PINS, descriptor: SPI_ADDR2_LE, values: { value: 0xcafe } }]);
  assert.deepEqual(sLe.txn([0x23, 0x81, 0, 0]), [0xff, 0xff, 0xaa, 0x55]);
  sLe.txn([0x23, 0x01, 0x77, 0x88]);
  assert.deepEqual(sLe.txn([0x23, 0x81, 0, 0]), [0xff, 0xff, 0x77, 0x88]);
  assert.deepEqual(sLe.txn([0x45, 0x83, 0, 0]), [0xff, 0xff, 0xca, 0xfe]);
  assert.equal(sLe.state().unmodeled, 0);
});

/* ========================================================================== *
 *  3. SPI 首字节同步状态返回（spi.statusByte）
 * ========================================================================== */
const SPI_STATUS_BYTE = {
  type: 'fixture-spi-status', datasheet: DS,
  quantities: {},
  registers: { status: { reset: 0x0e }, cfg: { reset: 0x08 } },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  spi: {
    mode: 0,
    header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } },
    statusByte: 'r.status',
  },
  map: [
    { at: 0x00, register: 'cfg', onWrite: [{ reg: 'status', set: ['r.status', ['or', 0x40]] }] },
    { at: 0x07, register: 'status' },
  ],
};

test('spi.statusByte shifts status synchronously on byte 0 for both hardware transfer and bit-bang next()', async () => {
  const s = await bench([{ id: 'd', type: 'spi-sensor', pins: SPI_PINS, descriptor: SPI_STATUS_BYTE }]);
  /* 首字节读 cfg(0x00)：byte0 同步回 0x0e，byte1 回 cfg=0x08 */
  assert.deepEqual(s.txn([0x80, 0x00]), [0x0e, 0x08]);
  /* 写 cfg(0x00) = 0x5a：byte0 仍回写前的 0x0e，写后 status 置 0x4e */
  assert.deepEqual(s.txn([0x00, 0x5a]), [0x0e, 0xff]);
  /* 下一次事务 byte0 同步回新 status 0x4e，byte1 回 cfg=0x5a */
  assert.deepEqual(s.txn([0x80, 0x00]), [0x4e, 0x5a]);

  /* 配合 addrBytes=2：byte0 回 statusByte，byte1 默认不驱动，配 headerMiso 时 byte1 回 headerMiso */
  const desc2 = { ...SPI_ADDR2_BE, registers: { ...SPI_ADDR2_BE.registers, st: { reset: 0x3c } }, spi: { ...SPI_ADDR2_BE.spi, statusByte: 'r.st', headerMiso: 0x00 } };
  const s2 = await bench([{ id: 'd', type: 'spi-sensor', pins: SPI_PINS, descriptor: desc2 }]);
  assert.deepEqual(s2.txn([0x81, 0x23, 0]), [0x3c, 0x00, 0xaa]);

  /* 位翻转 next() 预看首字节与 byte() 返回严格一致 */
  const h = deviceIo(spiSensor, { descriptor: SPI_STATUS_BYTE, values: {} });
  const peer = h.spi();
  peer.select(true);
  assert.equal(peer.next(), 0x0e);
  assert.equal(peer.byte(0x80, 0), 0x0e);
  assert.equal(peer.next(), 0x08);
  assert.equal(peer.byte(0x00, 0), 0x08);
  peer.select(false);
});

/* ========================================================================== *
 *  4. SMBus PEC CRC-8（i2c.pec: true）
 * ========================================================================== */
const SMBUS_REG_DESC = {
  type: 'fixture-smbus-reg', datasheet: DS,
  address: { default: 0x5a, allowed: [0x5a] },
  i2c: { pec: true },
  quantities: {},
  registers: { tobj: { reset: 0x3a66 }, cfg: { reset: 0x1122 } },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'none' },
  map: [
    { at: 0x07, register: 'tobj', bytes: 2, order: 'le', access: 'r' },
    { at: 0x25, register: 'cfg', bytes: 2, order: 'le', access: 'rw' },
  ],
};

const SMBUS_CMD_DESC = {
  type: 'fixture-smbus-cmd', datasheet: DS,
  address: { default: 0x5b, allowed: [0x5b] },
  i2c: { pec: true },
  quantities: {},
  registers: { val: { reset: 0x42 } },
  frames: { val: { fields: [{ value: 'r.val', bytes: 1 }] } },
  protocol: 'command',
  command: { bytes: 1 },
  read: { idle: null },
  commands: [
    { code: 0x10, do: [{ slot: 'answer', frame: 'val' }] },
    { code: 0x20, args: 1, do: [{ reg: 'val', set: 'arg' }] },
  ],
};

test('i2c.pec=true computes and validates SMBus CRC-8 (poly=0x07) for register reads and writes', async () => {
  const s = await bench([{ id: 'd', type: 'i2c-sensor', pins: I2C_PINS, descriptor: SMBUS_REG_DESC }]);
  /* Combined Read (MLX90614 经典向量): [0xB4, 0x07, 0xB5, 0x66, 0x3A] */
  const expectedPec = smbusCrc8([(0x5a << 1) | 0, 0x07, (0x5a << 1) | 1, 0x66, 0x3a]);
  assert.deepEqual(s.readReg(0x5a, 0x07, 3), [0x66, 0x3a, expectedPec]);

  /* 独立读（无前序写头）：PEC 仅覆盖 [addr<<1|1, d0, d1] */
  const standalonePec = smbusCrc8([(0x5a << 1) | 1, 0x66, 0x3a]);
  assert.deepEqual(s.read(0x5a, 3), [0x66, 0x3a, standalonePec]);

  /* 写寄存器带正确 PEC → ACK 并生效 */
  const goodWrPec = smbusCrc8([(0x5a << 1) | 0, 0x25, 0xcd, 0xab]);
  assert.equal(s.write(0x5a, [0x25, 0xcd, 0xab, goodWrPec]), true);
  assert.equal(s.state().cfg, 0xabcd);
  assert.equal(s.state().ignored, 0);

  /* 写寄存器带错误 PEC → NACK，不修改寄存器，ignored++ 并发 pec-error */
  const badRes = s.writeDetail(0x5a, [0x25, 0x00, 0x00, goodWrPec ^ 0xff]);
  assert.equal(badRes.ack, true);
  assert.deepEqual(badRes.acks, [true, true, true, false]);
  assert.equal(s.state().cfg, 0xabcd);
  assert.equal(s.state().ignored, 1);
  assert.equal(s.events.filter((e) => e.kind === 'pec-error').length, 1);

  /* 缺少 PEC 直接 STOP → 丢弃并 ignored++ */
  assert.equal(s.write(0x5a, [0x25, 0x11, 0x11]), true);
  assert.equal(s.state().cfg, 0xabcd);
  assert.equal(s.state().ignored, 2);
});

test('i2c.pec=true works on command protocol for combined read and write-with-PEC', async () => {
  const s = await bench([{ id: 'd', type: 'i2c-sensor', pins: I2C_PINS, descriptor: SMBUS_CMD_DESC }]);
  /* Combined Read: START 0x5B(W) 0x10 RepSTART 0x5B(R) -> [0x42, PEC] */
  const rdPec = smbusCrc8([(0x5b << 1) | 0, 0x10, (0x5b << 1) | 1, 0x42]);
  assert.deepEqual(s.readReg(0x5b, 0x10, 2), [0x42, rdPec]);

  /* Write command with bad PEC -> rejected */
  const badPec = smbusCrc8([(0x5b << 1) | 0, 0x20, 0x99]) ^ 1;
  assert.equal(s.write(0x5b, [0x20, 0x99, badPec]), false);
  assert.equal(s.state().val, 0x42);

  /* Write command with good PEC -> executed */
  const okPec = smbusCrc8([(0x5b << 1) | 0, 0x20, 0x99]);
  assert.equal(s.write(0x5b, [0x20, 0x99, okPec]), true);
  assert.equal(s.state().val, 0x99);
});

/* ========================================================================== *
 *  5. 变长读帧（readLenFrom）与引脚门控应答（gatePin）
 * ========================================================================== */
const VARLEN_BLOCK_DESC = {
  type: 'fixture-varlen-block', datasheet: DS,
  address: { default: 0x40, allowed: [0x40] },
  i2c: { pec: true },
  quantities: {},
  registers: { len: { reset: 2 }, d0: { reset: 0x11 }, d1: { reset: 0x22 }, d2: { reset: 0x33 }, mode: { reset: 0 } },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  spi: { mode: 0, header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } } },
  map: [
    { at: 0x00, register: 'len', readLenFrom: 'header' },
    { at: 0x01, register: 'd0' },
    { at: 0x02, register: 'd1' },
    { at: 0x03, register: 'd2' },
    { at: 0x10, register: 'd0', readLenFrom: ['r.mode', ['eq', 1], ['if', 3, 1]] },
    { at: 0x11, register: 'd1' },
    { at: 0x12, register: 'd2' },
    { at: 0x20, register: 'mode' },
  ],
};

test('readLenFrom supports header-driven block reads (with SMBus PEC and SPI) and expression-driven frame lengths', async () => {
  /* I2C SMBus Block Read: 首字节 len=2 → 读 [2, 0x11, 0x22, PEC, 0xFF] */
  const s = await bench([{ id: 'd', type: 'i2c-sensor', pins: I2C_PINS, descriptor: VARLEN_BLOCK_DESC }]);
  const pec2 = smbusCrc8([(0x40 << 1) | 0, 0x00, (0x40 << 1) | 1, 0x02, 0x11, 0x22]);
  assert.deepEqual(s.readReg(0x40, 0x00, 5), [0x02, 0x11, 0x22, pec2, 0xff]);

  /* 改 len=3 → 读 [3, 0x11, 0x22, 0x33, PEC] */
  const wrPec = smbusCrc8([(0x40 << 1) | 0, 0x00, 0x03]);
  assert.equal(s.write(0x40, [0x00, 0x03, wrPec]), true);
  const pec3 = smbusCrc8([(0x40 << 1) | 0, 0x00, (0x40 << 1) | 1, 0x03, 0x11, 0x22, 0x33]);
  assert.deepEqual(s.readReg(0x40, 0x00, 5), [0x03, 0x11, 0x22, 0x33, pec3]);

  /* 表达式长度：mode=0 时 0x10 只读 1 字节 + PEC；改 mode=1 后读 3 字节 + PEC */
  const pecM0 = smbusCrc8([(0x40 << 1) | 0, 0x10, (0x40 << 1) | 1, 0x11]);
  assert.deepEqual(s.readReg(0x40, 0x10, 3), [0x11, pecM0, 0xff]);
  assert.equal(s.write(0x40, [0x20, 0x01, smbusCrc8([(0x40 << 1) | 0, 0x20, 0x01])]), true);
  const pecM1 = smbusCrc8([(0x40 << 1) | 0, 0x10, (0x40 << 1) | 1, 0x11, 0x22, 0x33]);
  assert.deepEqual(s.readReg(0x40, 0x10, 4), [0x11, 0x22, 0x33, pecM1]);

  /* SPI 下同样支持 header 变长读与表达式变长读 */
  const sp = await bench([{ id: 'd', type: 'spi-sensor', pins: SPI_PINS, descriptor: VARLEN_BLOCK_DESC }]);
  assert.deepEqual(sp.txn([0x80 | 0x00, 0, 0, 0, 0]), [0xff, 0x02, 0x11, 0x22, 0xff]);
  assert.deepEqual(sp.txn([0x80 | 0x10, 0, 0]), [0xff, 0x11, 0xff]);
  sp.txn([0x20, 0x01]);
  assert.deepEqual(sp.txn([0x80 | 0x10, 0, 0, 0, 0]), [0xff, 0x11, 0x22, 0x33, 0xff]);

  /* command 协议下的 readLenFrom（{register, mask, shift, offset} 与 {header: true, mask, offset}） */
  const cmdVarDesc = {
    type: 'fixture-cmd-varlen', datasheet: DS,
    address: { default: 0x41, allowed: [0x41] },
    quantities: {},
    registers: { cfg: { reset: 0x10 }, hdr: { reset: 0x82 } },
    frames: {
      byReg: { fields: [{ value: 0x11223344, bytes: 4 }], readLenFrom: { register: 'cfg', mask: 0x30, shift: 4, offset: 1 } },
      byHdr: { fields: [{ value: 'r.hdr', bytes: 1 }, { value: 0xaabbcc, bytes: 3 }], readLenFrom: { header: true, mask: 0x0f, offset: 0 } },
    },
    protocol: 'command',
    command: { bytes: 1 },
    read: { idle: null },
    commands: [
      { code: 0x01, do: [{ slot: 'answer', frame: 'byReg' }] },
      { code: 0x02, do: [{ slot: 'answer', frame: 'byHdr' }] },
      { code: 0x03, args: 1, do: [{ reg: 'cfg', set: 'arg' }] },
    ],
  };
  const sc = await bench([{ id: 'd', type: 'i2c-sensor', pins: I2C_PINS, descriptor: cmdVarDesc }]);
  assert.equal(sc.write(0x41, [0x01]), true);
  /* cfg = 0x10 -> ((0x10 & 0x30) >> 4) + 1 = 2 bytes */
  assert.deepEqual(sc.read(0x41, 4), [0x11, 0x22, 0xff, 0xff]);
  assert.equal(sc.write(0x41, [0x03, 0x30]), true); // (3) + 1 = 4 bytes
  assert.equal(sc.write(0x41, [0x01]), true);
  assert.deepEqual(sc.read(0x41, 4), [0x11, 0x22, 0x33, 0x44]);
  assert.equal(sc.write(0x41, [0x02]), true);
  /* hdr = 0x82 -> mask 0x0f = 2 follow bytes -> 1 + 2 = 3 bytes total */
  assert.deepEqual(sc.read(0x41, 4), [0x82, 0xaa, 0xbb, 0xff]);
});

const GATED_I2C_DESC = {
  type: 'fixture-gated-i2c', datasheet: DS,
  address: { default: 0x52, allowed: [0x52] },
  gatePin: { pin: 'gate', activeLevel: 0 },
  quantities: {},
  registers: { id: { reset: 0x81 }, ctrl: { reset: 0 } },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  map: [
    { at: 0x00, register: 'id', access: 'r' },
    { at: 0x01, register: 'ctrl' },
  ],
  state: { id: 'r.id', ctrl: 'r.ctrl', awake: 'gate.active', unmodeled: 'c.unmodeled' },
};

const GATED_SPI_DESC = {
  ...GATED_I2C_DESC,
  type: 'fixture-gated-spi',
  gatePin: { pin: 'gate', activeLevel: 1 },
  spi: { mode: 0, header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } } },
};

test('gatePin blocks I2C (NACK) and SPI (ignore) transactions when inactive, and passes when active or unwired', async () => {
  /* I2C 低有效（模拟 nWAKE） */
  const s = await bench([{ id: 'd', type: 'i2c-sensor', pins: { ...I2C_PINS, gate: 'WAKE' }, descriptor: GATED_I2C_DESC }]);
  s.drivePin('WAKE', 1);
  assert.equal(s.state().awake, false);
  assert.equal(s.readReg(0x52, 0x00, 1), null, 'NACK when nWAKE is high');
  assert.equal(s.write(0x52, [0x01, 0xaa]), false);
  assert.equal(s.state().ctrl, 0);

  s.drivePin('WAKE', 0);
  assert.equal(s.state().awake, true);
  assert.deepEqual(s.readReg(0x52, 0x00, 1), [0x81]);
  assert.equal(s.write(0x52, [0x01, 0xaa]), true);
  assert.equal(s.state().ctrl, 0xaa);

  /* 未接线时默认放行 */
  const unwired = await bench([{ id: 'd', type: 'i2c-sensor', pins: I2C_PINS, descriptor: GATED_I2C_DESC }]);
  assert.deepEqual(unwired.readReg(0x52, 0x00, 1), [0x81]);

  /* SPI 高有效门控 */
  const sp = await bench([{ id: 'd', type: 'spi-sensor', pins: { ...SPI_PINS, gate: 'EN' }, descriptor: GATED_SPI_DESC }]);
  sp.drivePin('EN', 0);
  assert.equal(sp.state().awake, false);
  assert.deepEqual(sp.txn([0x80 | 0x00, 0]), [0xff, 0xff]);
  sp.txn([0x01, 0x55]);
  assert.equal(sp.state().ctrl, 0);
  assert.equal(sp.state().unmodeled, 0);

  sp.drivePin('EN', 1);
  assert.equal(sp.state().awake, true);
  assert.deepEqual(sp.txn([0x80 | 0x00, 0]), [0xff, 0x81]);
  sp.txn([0x01, 0x55]);
  assert.equal(sp.state().ctrl, 0x55);
});

test('compileDescriptor shape validator rejects invalid shapes for all 5 Phase 2B engine extensions', () => {
  const base = DESCRIPTORS.adxl345;
  const prob = (patch) => compileDescriptor({ ...base, ...patch }).problems.join(' | ');
  /* spi.addrBytes / addrOrder / statusByte */
  assert.match(prob({ spi: { ...base.spi, addrBytes: 3 } }), /spi\.addrBytes/);
  assert.match(prob({ spi: { ...base.spi, addrOrder: 'mid' } }), /spi\.addrOrder/);
  assert.match(prob({ spi: { ...base.spi, addrOrder: 'be', header: { ...base.spi.header, order: 'le' } } }), /conflict/);
  assert.match(prob({ spi: { ...base.spi, statusByte: null } }), /spi\.statusByte/);
  assert.match(prob({ spi: { ...base.spi, statusByte: 'r.nope' } }), /unknown reference "r\.nope"/);
  /* i2c.pec */
  assert.match(prob({ i2c: { pec: 'yes' } }), /i2c\.pec must be a boolean/);
  assert.match(prob({ i2c: { extra: true } }), /i2c must be/);
  const { address: _, ...spiOnly } = base;
  assert.match(compileDescriptor({ ...spiOnly, i2c: { pec: true } }).problems.join(' | '), /i2c\.pec requires an I2C/);
  /* readLenFrom */
  assert.match(prob({ readLenFrom: null }), /readLenFrom/);
  assert.match(prob({ readLenFrom: true }), /readLenFrom/);
  assert.match(prob({ readLenFrom: -2 }), /readLenFrom/);
  assert.match(prob({ readLenFrom: 'bogus' }), /neither a 0x\.\. number nor a reference/);
  assert.match(prob({ readLenFrom: { register: 'noSuchReg' } }), /unknown or invalid register/);
  assert.match(prob({ readLenFrom: { header: true, mask: 0 } }), /mask must be 1\.\.255/);
  assert.match(prob({ readLenFrom: { header: true, register: 'devid' } }), /exactly one of header: true or register/);
  /* gatePin */
  assert.match(prob({ gatePin: { pin: 'wake', activeLevel: 2 } }), /gatePin needs/);
  assert.match(prob({ gatePin: { pin: 'sda', activeLevel: 0 } }), /gatePin needs/);
  assert.match(prob({ gatePin: { pin: 'cs', activeLevel: 0 } }), /gatePin cannot be an SPI pin/);
  assert.match(prob({ resetPin: { pin: 'g', active: 0 }, gatePin: { pin: 'g', activeLevel: 1 } }), /cannot match resetPin/);
});

/* ========================================================================== *
 *  6. 新增内置描述文件：nsht30 与 icm20948 / icm20948-spi
 * ========================================================================== */
test('nsht30: I2C single-shot, clock stretching, periodic, status, serial number and CRC-8', async () => {
  assert.ok('nsht30' in DESCRIPTORS);
  assert.ok(DEVICE_TYPES.has('nsht30'));
  assert.deepEqual(DEVICE_TYPES.get('nsht30').chips, ['NSHT30', 'NSHT30-DSPR', 'NSHT30-DSNR']);

  const s = await bench([{ id: 'd', type: 'nsht30', pins: { ...I2C_PINS, rst: 'RST' }, temperature: 26.5, humidity: 62.5 }]);
  const word = (v) => [(v >> 8) & 0xff, v & 0xff, sensirionCrc8([(v >> 8) & 0xff, v & 0xff])];
  const st = Math.round(((26.5 + 45) / 175) * 65535);
  const srh = Math.round((62.5 / 100) * 65535);
  s.advance(1000);

  /* 单次不延展：15 ms 前 NACK，到期返回 T/RH + CRC-8 */
  assert.equal(s.write(0x44, [0x24, 0x00]), true);
  assert.equal(s.read(0x44, 6), null);
  s.advance(15_000);
  assert.deepEqual(s.read(0x44, 6), [...word(st), ...word(srh)]);

  /* 时钟延展立即完成 */
  s.send({ device: 'd', action: 'set', temperature: -10, humidity: 20 });
  assert.equal(s.write(0x44, [0x2c, 0x06]), true);
  assert.deepEqual(s.read(0x44, 6), [...word(Math.round(((-10 + 45) / 175) * 65535)), ...word(Math.round((20 / 100) * 65535))]);

  /* 序列号与状态寄存器 */
  assert.equal(s.write(0x44, [0x37, 0x80]), true);
  assert.deepEqual(s.read(0x44, 6), [...word(0x0300), ...word(0x5430)]);
  assert.equal(s.write(0x44, [0xf3, 0x2d]), true);
  assert.deepEqual(s.read(0x44, 3), word(0x8010));
  assert.equal(s.state().unmodeled, 0);
});

test('icm20948 and icm20948-spi: REG_BANK_SEL switching, 6-axis + temp + AK09916 mag match across I2C and SPI modes 0/3', async () => {
  assert.ok('icm20948' in DESCRIPTORS);
  assert.ok(DEVICE_TYPES.has('icm20948'));
  assert.ok(DEVICE_TYPES.has('icm20948-spi'));

  const initial = { accelX: 0.5, accelY: -1.0, accelZ: 1.5, gyroX: 100, gyroY: -50, gyroZ: 25, magX: 30, magY: -45, magZ: 15, temperature: 31 };
  for (const mode of [0, 3]) {
    const s = await bench([
      { id: 'i2c', type: 'icm20948', pins: I2C_PINS, ...initial },
      { id: 'spi', type: 'icm20948-spi', pins: SPI_PINS, ...initial },
    ]);
    const rd = (reg, n) => {
      const a = s.readReg(0x69, reg, n);
      const b = s.txn([0x80 | reg, ...Array(n).fill(0)], mode).slice(1);
      assert.deepEqual(b, a, `mode ${mode} reg 0x${reg.toString(16)}`);
      return a;
    };
    const wr = (reg, ...bytes) => {
      assert.equal(s.write(0x69, [reg, ...bytes]), true);
      s.txn([reg, ...bytes], mode);
    };

    /* Bank 0: WHO_AM_I = 0xEA, PWR_MGMT_1 = 0x41 (sleep) */
    assert.deepEqual(rd(0x00, 1), [0xea]);
    assert.deepEqual(rd(0x06, 1), [0x41]);

    /* 切 Bank 2 (REG_BANK_SEL = 0x20): 设 GYRO_SMPLRT_DIV=10, GYRO_CONFIG_1=±500dps(0x03), ACCEL_CONFIG=±4g(0x03) */
    wr(0x7f, 0x20);
    wr(0x00, 0x0a);
    wr(0x01, 0x03);
    wr(0x14, 0x03);
    assert.deepEqual(rd(0x00, 2), [0x0a, 0x03]);
    assert.deepEqual(rd(0x14, 1), [0x03]);
    assert.equal(s.state('spi').bank, 2);

    /* 切 Bank 3 (REG_BANK_SEL = 0x30): 探测 AK09916 WIA2 (0x0C, reg 0x01) */
    wr(0x7f, 0x30);
    wr(0x03, 0x8c, 0x01, 0x81);
    wr(0x7f, 0x00);
    assert.deepEqual(rd(0x00, 1), [0xea], 'Bank 2 write to 0x00 did not clobber Bank 0 WHO_AM_I');
    assert.deepEqual(rd(0x3b, 1), [0x09], 'AK09916 WIA2 = 0x09 via EXT_SLV_SENS_DATA_00');

    /* 切 Bank 3 设读取 AK09916 HXL (0x11)，再切回 Bank 0 唤醒并采样 */
    wr(0x7f, 0x30);
    wr(0x04, 0x11);
    wr(0x7f, 0x00);
    wr(0x06, 0x01); // wake up
    s.advance(10_000); // > 11 * 888.89 us = 9778 us

    const be16 = (v) => [(v >> 8) & 0xff, v & 0xff];
    const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];
    const expectedImu = [
      ...be16(Math.round(0.5 * 8192)),
      ...be16(Math.round(-1.0 * 8192) & 0xffff),
      ...be16(Math.round(1.5 * 8192)),
      ...be16(Math.round(100 * 65.5)),
      ...be16(Math.round(-50 * 65.5) & 0xffff),
      ...be16(Math.round(25 * 65.5)),
      ...be16(Math.round((31 - 21) * 333.87)),
    ];
    assert.deepEqual(rd(0x2d, 14), expectedImu);

    const expectedMag = [
      ...le16(Math.round(30 / 0.15)),
      ...le16(Math.round(-45 / 0.15) & 0xffff),
      ...le16(Math.round(15 / 0.15)),
    ];
    assert.deepEqual(rd(0x3b, 6), expectedMag);
    assert.deepEqual(s.state('spi'), s.state('i2c'));
    assert.equal(s.state('spi').unmodeled, 0);

    /* DEVICE_RESET 恢复所有 Bank 默认值 */
    wr(0x06, 0x80);
    assert.deepEqual(rd(0x06, 1), [0x41]);
    wr(0x7f, 0x20);
    assert.deepEqual(rd(0x00, 2), [0x00, 0x01]);
  }
});

/* ========================================================================== *
 *  7. 5 颗 I2C→SPI 伴生模型（PHASE2_SPI_COMPANIONS）
 * ========================================================================== */
test('PHASE2_SPI_COMPANIONS exposes all 5 companion SPI devices with valid catalog contracts', async () => {
  assert.deepEqual(
    PHASE2_SPI_COMPANIONS.map((d) => d.type),
    ['bmp388-spi', 'ens160-spi', 'lis3dh-spi', 'mpu6500-spi', 'ms5611-spi'],
  );
  assert.deepEqual(lis3dhSpi.chips, ['LIS3DH', 'LIS2DH12']);
  assert.deepEqual(bmp388Spi.chips, ['BMP388']);
  assert.deepEqual(ens160Spi.chips, ['ENS160']);
  assert.deepEqual(mpu6500Spi.chips, ['MPU-6500', 'MPU6500']);
  assert.deepEqual(ms5611Spi.chips, ['MS5611-01BA03', 'MS5611-01BA', 'MS5611']);

  for (const def of PHASE2_SPI_COMPANIONS) {
    assert.deepEqual(def.needs, ['spi']);
    assert.deepEqual(def.pins, ['mosi', 'sck', 'cs']);
    assert.ok(def.optionalPins.includes('miso'));
    assert.equal('address' in (def.params ?? {}), false);
    const s = await bench([{ id: 'd', type: def.type, pins: SPI_PINS }]);
    const state = s.state();
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
    const obs = def.observations.map((o) => o.path).sort();
    assert.deepEqual(Object.keys(state).sort(), obs, `${def.type} observations match state keys`);
    for (const { path, type } of def.observations) {
      const v = state[path];
      if (v === null || v === undefined || type === 'mixed') continue;
      assert.equal(Array.isArray(v) ? 'array' : typeof v, type, `${def.type}.${path}`);
    }
  }
});

test('bmp388-spi: dummy byte on read, paired writes, forced conversion matches bmp388 I2C & modes 0/3', async () => {
  for (const mode of [0, 3]) {
    const s = await bench([
      { id: 'i2c', type: 'bmp388', pins: I2C_PINS, temperature: 23.4, pressure: 1005.5 },
      { id: 'spi', type: 'bmp388-spi', pins: SPI_PINS, temperature: 23.4, pressure: 1005.5 },
    ]);
    /* BMP388 SPI 读首字节后必须有 1 字节 dummy(0x00) 再出寄存器 */
    assert.deepEqual(s.txn([0x80 | 0x00, 0, 0], mode), [0xff, 0x00, 0x50]);
    assert.deepEqual(s.readReg(0x77, 0x00, 1), [0x50]);
    /* 成对写 OSR=0x00 和 PWR_CTRL=0x13 (forced, press+temp) */
    s.write(0x77, [0x1c, 0x00, 0x1b, 0x13]);
    s.txn([0x1c, 0x00, 0x1b, 0x13], mode);
    s.advance(10_000);
    const i2cData = s.readReg(0x77, 0x04, 6);
    const spiFrame = s.txn([0x80 | 0x04, 0, 0, 0, 0, 0, 0, 0], mode);
    assert.equal(spiFrame[1], 0x00, 'dummy byte before DATA_0');
    assert.deepEqual(spiFrame.slice(2), i2cData);
    const up = i2cData[0] | (i2cData[1] << 8) | (i2cData[2] << 16);
    const ut = i2cData[3] | (i2cData[4] << 8) | (i2cData[5] << 16);
    const calib = {
      t1: BMP388_TRIM.T1 / 2 ** -8, t2: BMP388_TRIM.T2 / 2 ** 30, t3: BMP388_TRIM.T3 / 2 ** 48,
      p1: (BMP388_TRIM.P1 - 2 ** 14) / 2 ** 20, p2: (BMP388_TRIM.P2 - 2 ** 14) / 2 ** 29,
      p3: BMP388_TRIM.P3 / 2 ** 32, p4: BMP388_TRIM.P4 / 2 ** 37, p5: BMP388_TRIM.P5 / 2 ** -3,
      p6: BMP388_TRIM.P6 / 2 ** 6, p7: BMP388_TRIM.P7 / 2 ** 8, p8: BMP388_TRIM.P8 / 2 ** 15,
      p9: BMP388_TRIM.P9 / 2 ** 48, p10: BMP388_TRIM.P10 / 2 ** 48, p11: BMP388_TRIM.P11 / 2 ** 65,
    };
    const comp = bmp388Compensate(calib, ut, up);
    assert.ok(Math.abs(comp.temperature - 23.4) < 0.05);
    assert.ok(Math.abs(comp.pressure / 100 - 1005.5) < 0.1);
    assert.deepEqual(s.state('spi'), s.state('i2c'));
    /* 非法模式 1 计 unmodeled */
    assert.deepEqual(s.txn([0x80 | 0x00, 0, 0], 1), [0xff, 0xff, 0xff]);
    assert.equal(s.state('spi').unmodeled, 1);
  }
});

test('ens160-spi: (addr<<1)|rw header matches ens160 I2C for PART_ID, GET_APPVER, STANDARD air data and MISR', async () => {
  const s = await bench([
    { id: 'i2c', type: 'ens160', pins: I2C_PINS, aqi: 3, tvoc: 420, eco2: 1250, uptimeS: 300 },
    { id: 'spi', type: 'ens160-spi', pins: SPI_PINS, aqi: 3, tvoc: 420, eco2: 1250, uptimeS: 300 },
  ]);
  /* PART_ID (0x00): SPI 地址字节 (0x00 << 1) | 1 = 0x01 → 小端 0x0160 */
  assert.deepEqual(s.txn([0x01, 0, 0], 0), [0xff, 0x60, 0x01]);
  assert.deepEqual(s.readReg(0x53, 0x00, 2), [0x60, 0x01]);
  /* COMMAND = GET_APPVER (0x0E) → GPR_READ4..6 = [5, 4, 6] */
  s.write(0x53, [0x12, 0x0e]);
  s.txn([(0x12 << 1) | 0, 0x0e], 0);
  assert.deepEqual(s.txn([(0x48 << 1) | 1, ...Array(8).fill(0)], 0).slice(1), s.readReg(0x53, 0x48, 8));
  /* 切 STANDARD 模式 (0x10 = 0x02)，推进 1 秒读取 0x20..0x25 + MISR(0x38) */
  s.write(0x53, [0x10, 0x02]);
  s.txn([(0x10 << 1) | 0, 0x02], 0);
  s.advance(1_000_000);
  const i2cAir = s.readReg(0x53, 0x20, 6);
  const spiAir = s.txn([(0x20 << 1) | 1, ...Array(6).fill(0)], 0).slice(1);
  assert.deepEqual(spiAir, i2cAir);
  assert.equal(spiAir[1], 3);
  assert.equal(spiAir[2] | (spiAir[3] << 8), 420);
  assert.equal(spiAir[4] | (spiAir[5] << 8), 1250);
  assert.deepEqual(s.txn([(0x38 << 1) | 1, 0], 0).slice(1), s.readReg(0x53, 0x38, 1));
  assert.deepEqual(s.state('spi'), s.state('i2c'));
  /* 非法模式 3 计 unmodeled */
  assert.deepEqual(s.txn([0x01, 0, 0], 3), [0xff, 0xff, 0xff]);
  assert.equal(s.state('spi').unmodeled, 1);
});

test('lis3dh-spi: R/W + M/S + 6-bit address matches lis3dh I2C, supports modes 0/3 and SIM 3-wire mute', async () => {
  for (const mode of [0, 3]) {
    const s = await bench([
      { id: 'i2c', type: 'lis3dh', pins: I2C_PINS, x: 0.5, y: -0.25, z: 1.0 },
      { id: 'spi', type: 'lis3dh-spi', pins: SPI_PINS, x: 0.5, y: -0.25, z: 1.0 },
    ]);
    assert.deepEqual(s.txn([0x80 | 0x0f, 0], mode), [0xff, 0x33]);
    /* CTRL_REG1 = 0x57 (100 Hz XYZ), CTRL_REG4 = 0x18 (±4g, HR 12-bit: 2 mg/LSB) */
    s.write(0x18, [0x20, 0x57]);
    s.write(0x18, [0x23, 0x18]);
    s.txn([0x20, 0x57], mode);
    s.txn([0x23, 0x18], mode);
    s.advance(10_000);
    /* M/S = 1 (0x40) 多字节读 0x28..0x2D */
    const i2cOut = s.readReg(0x18, 0x80 | 0x28, 6);
    const spiOut = s.txn([0xc0 | 0x28, 0, 0, 0, 0, 0, 0], mode).slice(1);
    assert.deepEqual(spiOut, i2cOut);
    /* M/S = 0 单字节重复读 0x0F 不递增 */
    assert.deepEqual(s.txn([0x80 | 0x0f, 0, 0], mode), [0xff, 0x33, 0x33]);
    /* SIM = 1 (bit0 of CTRL_REG4) 3 线模式静音 SDO */
    s.txn([0x23, 0x19], mode);
    assert.deepEqual(s.txn([0x80 | 0x0f, 0], mode), [0xff, 0xff]);
    s.txn([0x23, 0x18], mode);
    assert.deepEqual(s.txn([0x80 | 0x0f, 0], mode), [0xff, 0x33]);
    assert.equal(s.state('spi').unmodeled, 0);
  }
});

test('mpu6500-spi: WHO_AM_I=0x70, burst read 0x3B..0x48 and config match mpu6500 I2C across modes 0/3', async () => {
  const initial = { ax: 0.25, ay: -0.5, az: 1.0, gx: 65.5, gy: -131, gz: 32.75, temperature: 26 };
  for (const mode of [0, 3]) {
    const s = await bench([
      { id: 'i2c', type: 'mpu6500', pins: I2C_PINS, ...initial },
      { id: 'spi', type: 'mpu6500-spi', pins: SPI_PINS, ...initial },
    ]);
    assert.deepEqual(s.txn([0x80 | 0x75, 0], mode), [0xff, 0x70]);
    /* 设 ACCEL_CONFIG ±4g (0x08), GYRO_CONFIG ±500dps (0x08), DLPF=1, SMPLRT_DIV=9 (100 Hz) */
    s.write(0x68, [0x19, 0x09, 0x01, 0x08, 0x08]);
    s.txn([0x19, 0x09, 0x01, 0x08, 0x08], mode);
    s.advance(10_000);
    const i2cBuf = s.readReg(0x68, 0x3b, 14);
    const spiBuf = s.txn([0x80 | 0x3b, ...Array(14).fill(0)], mode).slice(1);
    assert.deepEqual(spiBuf, i2cBuf);
    assert.deepEqual(s.state('spi'), s.state('i2c'));
    /* 非法模式 2 计 unmodeled */
    assert.deepEqual(s.txn([0x80 | 0x75, 0], 2), [0xff, 0xff]);
    assert.equal(s.state('spi').unmodeled, 1);
  }
});

test('ms5611-spi: Reset, PROM CRC-4, D1/D2 conversions and ADC reads match ms5611 I2C bit-for-bit', async () => {
  for (const mode of [0, 3]) {
    const s = await bench([
      { id: 'i2c', type: 'ms5611', pins: I2C_PINS, temperature: 15.25, pressure: 982.4 },
      { id: 'spi', type: 'ms5611-spi', pins: SPI_PINS, temperature: 15.25, pressure: 982.4 },
    ]);
    /* 复位 0x1E + 2.8 ms 忙期 */
    s.write(0x77, [0x1e]);
    s.txn([0x1e], mode);
    /* 忙期内命令丢弃计 ignored */
    s.write(0x77, [0x48]);
    s.txn([0x48], mode);
    assert.equal(s.state('spi').ignored, 1);
    s.advance(2800);

    /* 读全部 8 个 PROM 字，与 I2C 一致且 CRC-4 校验通过 */
    const words = [];
    for (let k = 0; k < 8; k++) {
      const cmd = 0xa0 + 2 * k;
      s.write(0x77, [cmd]);
      const i2cW = s.read(0x77, 2);
      const spiW = s.txn([cmd, 0, 0], mode).slice(1);
      assert.deepEqual(spiW, i2cW, `PROM word ${k}`);
      words.push((spiW[0] << 8) | spiW[1]);
    }
    assert.equal(words[7] & 0x0f, crc4(words, 'word7'));

    /* 转换 D2 (OSR 4096 = 0x58, 8.22 ms) */
    s.write(0x77, [0x58]);
    s.txn([0x58], mode);
    s.advance(8220);
    s.write(0x77, [0x00]);
    const i2cD2 = s.read(0x77, 3);
    const spiD2 = s.txn([0x00, 0, 0, 0], mode).slice(1);
    assert.deepEqual(spiD2, i2cD2);
    /* 重复读 ADC 返回 0 */
    assert.deepEqual(s.txn([0x00, 0, 0, 0], mode).slice(1), [0, 0, 0]);

    /* 转换 D1 (OSR 4096 = 0x48, 8.22 ms) */
    s.write(0x77, [0x48]);
    s.txn([0x48], mode);
    s.advance(8220);
    s.write(0x77, [0x00]);
    const i2cD1 = s.read(0x77, 3);
    const spiD1 = s.txn([0x00, 0, 0, 0], mode).slice(1);
    assert.deepEqual(spiD1, i2cD1);
    assert.deepEqual(s.state('spi'), s.state('i2c'));
    assert.equal(s.state('spi').unmodeled, 0);

    /* 非法模式与未知命令计 unmodeled */
    s.txn([0x00, 0, 0, 0], 1);
    s.txn([0x77], mode);
    assert.equal(s.state('spi').unmodeled, 2);
  }
});

test('all 5 companion SPI devices align bit-bang next() with byte() and reset cleanly on power cycle', () => {
  const cases = [
    [bmp388Spi, [0x80 | 0x00, 0x00, 0x00], [undefined, 0x00, 0x50]],
    [ens160Spi, [(0x00 << 1) | 1, 0x00, 0x00], [undefined, 0x60, 0x01]],
    [lis3dhSpi, [0x80 | 0x0f, 0x00], [undefined, 0x33]],
    [mpu6500Spi, [0x80 | 0x75, 0x00], [undefined, 0x70]],
    [ms5611Spi, [0xa2, 0x00, 0x00], [undefined, 40127 >> 8, 40127 & 0xff]],
  ];
  for (const [def, tx, expected] of cases) {
    const h = deviceIo(def);
    const peer = h.spi();
    if (def === ms5611Spi) {
      peer.select(true); peer.byte(0x1e, 0); peer.select(false);
      h.advance(2800);
    }
    peer.select(true);
    for (let i = 0; i < tx.length; i++) {
      const peeked = peer.next();
      const got = peer.byte(tx[i], 0);
      assert.equal(peeked, expected[i], `${def.type} next()[${i}]`);
      assert.equal(got, expected[i], `${def.type} byte()[${i}]`);
    }
    peer.select(false);
    h.device.power(false);
    h.device.power(true);
    assert.equal(h.device.state().unmodeled, 0, `${def.type} clean after power cycle`);
  }
});
