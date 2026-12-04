/**
 * [INPUT]: 依赖 test/sim/described-harness、src/sim/devices/described 的 engine/mt6816/ad7793/lps35hw/lsm6ds、src/sim/devices/input/at24cxx、
 *          src/sim/world 的 McuPort/loadCircuit/createWorld、公开 simulate API、真实第三方 Arduino 库（SimpleFOCDrivers 1.0.9 + Simple FOC 2.4.0、
 *          NHB_AD7794 1.2.1、I2C_EEPROM 1.9.4、Adafruit LPS35HW 1.0.6、Adafruit LSM6DS 4.7.4）与 test/sim/sketches/w1b_* 草图。
 * [OUTPUT]: Wave 1B 离线 + UNO 真实库真编译真仿真 E2E 回归：MT6816（SPI 模式 3、0x03/0x04/0x05、14 位角度与偶校验、无磁与超速标志、头字节 0x00、突发与单次 16 位读、刺激变化）、
 *           AD7793（通信寄存器 WEN/RW/RS、ID=0x4B、STATUS RDY/ERR/SR3/CH、MODE 连续/单次/空闲/掉电、CONFIG 通道/增益/参考/单双极性、24 位转换与 32 个 1 复位、CS 低内背靠背帧）、
 *           AT24Cxx（AT24C02..AT24C256 全 8 型号 1/2 字节寻址、多块 I2C 地址、8/16/32/64B 页写回绕、顺序读回绕、tWR 应答轮询、WP 写保护、persist 断电持久化开关）、
 *           LPS35HW-SPI 与 LSM6DS3-SPI / LSM6DSO-SPI（模式 0 与 3、I2C 与 SPI 同脚本一致性、IF_ADD_INC / IF_INC、3 线 SIM、硬件与软件位翻转 SPI 模式 0/3、错误模式 unmodeled）。
 * [POS]: test/sim 的 Wave 1B 离线与 E2E 测试（离线用例 npm test 必跑，真实库 UNO 固件用例由 ITERB_E2E=1 启用）；预期值全部按数据手册公式与表格独立计算。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { compileDescriptor, describedSpiDevice } from '../../src/sim/devices/described/engine.mjs';
import ad7793Descriptor from '../../src/sim/devices/described/ad7793.mjs';
import lps35hwDescriptor from '../../src/sim/devices/described/lps35hw.mjs';
import { lsm6ds3, lsm6dso } from '../../src/sim/devices/described/lsm6ds.mjs';
import mt6816Descriptor from '../../src/sim/devices/described/mt6816.mjs';
import { AT24CXX_MODELS, at24cxx } from '../../src/sim/devices/input/at24cxx.mjs';
import { DEVICE_TYPES, describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { le16, one, oneSpi, u16, world } from './described-harness.mjs';

for (const def of [describedSpiDevice(mt6816Descriptor), describedSpiDevice(ad7793Descriptor), at24cxx]) {
  if (!DEVICE_TYPES.has(def.type)) DEVICE_TYPES.set(def.type, def);
}

/* ================================ MT6816（MagnTek Rev. 2.1） ================================ */
function mt6816Expected(angleDeg, noMag = false, overSpeed = false) {
  const code = Math.floor((angleDeg / 360) * 16384) & 0x3fff;
  const word15 = (code << 1) | (noMag ? 1 : 0);
  let p = word15;
  p ^= p >> 8; p ^= p >> 4; p ^= p >> 2; p ^= p >> 1;
  const pc = p & 1;
  const reg03 = (code >> 6) & 0xff;
  const reg04 = ((code & 0x3f) << 2) | (noMag ? 2 : 0) | pc;
  const reg05 = overSpeed ? 0x08 : 0x00;
  return { code, pc, reg03, reg04, reg05 };
}

test('mt6816: descriptor compiles cleanly, is JSON-serializable and exposes SPI-only wiring', () => {
  assert.deepEqual(compileDescriptor(JSON.parse(JSON.stringify(mt6816Descriptor))).problems, []);
  const def = DEVICE_TYPES.get('mt6816');
  assert.deepEqual(def.needs, ['spi']);
  assert.deepEqual(def.pins, ['mosi', 'sck', 'cs']);
  assert.deepEqual(def.optionalPins, ['miso']);
  assert.deepEqual(def.chips, ['MT6816']);
});

test('mt6816: SPI mode 3 reads 0x03/0x04/0x05 with 14-bit angle, even parity, No_Mag_Warning, Over_Speed and stimulus updates', async () => {
  const s = await oneSpi('mt6816', { angle: 90, noMag: false, overSpeed: false });
  const e1 = mt6816Expected(90, false, false);
  /* 两次独立 16 位 SPI 事务（模拟 SimpleFOCDrivers）：头字节期间 MISO 为 0x00 */
  const t03 = s.txn([0x83, 0x00], 3);
  const t04 = s.txn([0x84, 0x00], 3);
  const t05 = s.txn([0x85, 0x00], 3);
  assert.deepEqual(t03, [0x00, e1.reg03]);
  assert.deepEqual(t04, [0x00, e1.reg04]);
  assert.deepEqual(t05, [0x00, e1.reg05]);
  /* 偶校验验证：16 位字含偶数个 1 */
  const word = (t03[1] << 8) | t04[1];
  let parityCheck = word;
  parityCheck ^= parityCheck >> 8; parityCheck ^= parityCheck >> 4; parityCheck ^= parityCheck >> 2; parityCheck ^= parityCheck >> 1;
  assert.equal((~parityCheck) & 1, 1, 'even parity passes');
  assert.equal(word >> 2, e1.code);

  /* 刺激改变角度、无磁与超速标志，再验证突发连续读 0x03..0x05 */
  s.send({ device: 'd', action: 'set', angle: 271.25, noMag: true, overSpeed: true });
  const e2 = mt6816Expected(271.25, true, true);
  assert.deepEqual(s.txn([0x83, 0x00, 0x00, 0x00], 3), [0x00, e2.reg03, e2.reg04, e2.reg05]);
  /* 读 0x03 时锁存 0x04：中途修改角度仍读到同一次采样的 0x04 */
  const mid03 = s.txn([0x83, 0x00], 3);
  s.send({ device: 'd', action: 'set', angle: 12.5, noMag: false, overSpeed: false });
  const mid04 = s.txn([0x84, 0x00], 3);
  assert.deepEqual([mid03[1], mid04[1]], [e2.reg03, e2.reg04], '0x04 stays latched to 0x03 read');
  const e3 = mt6816Expected(12.5, false, false);
  assert.deepEqual(s.txn([0x83, 0x00, 0x00, 0x00], 3), [0x00, e3.reg03, e3.reg04, e3.reg05]);
  assert.equal(s.state().unmodeled, 0);

  /* 360° 回绕到 0，写只读寄存器计 ignored，非模式 3 与表外地址计 unmodeled */
  s.send({ device: 'd', action: 'set', angle: 360 });
  assert.equal(s.state().code, 0);
  s.txn([0x03, 0xaa], 3);
  assert.equal(s.state().ignored, 1);
  s.txn([0x83, 0x00], 0);
  s.txn([0x80 | 0x10, 0x00], 3);
  assert.equal(s.state().unmodeled, 2);
});

/* ================================ AD7793（Analog Devices Rev. B） ================================ */
const adUni = (v, gain, vref) => Math.max(0, Math.min(0xffffff, Math.round((v * gain / vref) * 16777216)));
const adBi = (v, gain, vref) => Math.max(0, Math.min(0xffffff, Math.round(8388608 * ((v * gain / vref) + 1))));
const be24 = (v) => [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];

test('ad7793: descriptor compiles cleanly, reset values match Table 11 (ID=0x4B, STATUS=0x88, MODE=0x000A, CONFIG=0x0710)', async () => {
  assert.deepEqual(compileDescriptor(JSON.parse(JSON.stringify(ad7793Descriptor))).problems, []);
  const s = await oneSpi('ad7793', { ain1: 0.01 });
  assert.deepEqual(s.txn([0x60, 0xff], 3), [0xff, 0x4b], 'ID = 0x4B (0xXB)');
  assert.equal(s.txn([0x60, 0xff], 3)[1] & 0x0f, 0x0b);
  assert.deepEqual(s.txn([0x40, 0xff], 3), [0xff, 0x88], 'STATUS = 0x88 (RDY=1, SR3=1, CH=0)');
  assert.deepEqual(s.txn([0x48, 0xff, 0xff], 3), [0xff, 0x00, 0x0a], 'MODE = 0x000A');
  assert.deepEqual(s.txn([0x50, 0xff, 0xff], 3), [0xff, 0x07, 0x10], 'CONFIG = 0x0710');
  assert.deepEqual(s.txn([0x70, 0xff, 0xff, 0xff], 3), [0xff, 0x80, 0x00, 0x00], 'OFFSET = 0x800000');
  assert.equal(s.state().unmodeled, 0);
});

test('ad7793: single & continuous conversions, framed CS-low sequences, channels, gain/ref/coding, ERR clamp and 32-ones reset', async () => {
  const s = await oneSpi('ad7793', { ain1: 1.25, ain2: 0.25, ain3: -0.1, temperature: 30, avdd: 3.3, vref: 2.5 });
  /* 写 CONFIG: CH0 (AIN1), Bipolar, Gain=1, Ext ref (2.5V), BUF=1 -> 0x0010 */
  s.txn([0x10, 0x00, 0x10], 3);
  /* 写 MODE: Single conversion (MD=001 -> 0x2000), 470 Hz (FS=1 -> 4 ms) */
  s.txn([0x08, 0x20, 0x01], 3);
  s.advance(3999);
  assert.equal(s.txn([0x40, 0xff], 3)[1] & 0x80, 0x80, 'RDY stays 1 before 4 ms');
  s.advance(1);
  /* 同一 CS 低电平内背靠背读 STATUS + DATA（NHB_AD7794 形态） */
  const backToBack = s.txn([0x40, 0xff, 0x58, 0xff, 0xff, 0xff], 3);
  assert.equal(backToBack[1], 0x08, 'STATUS: RDY=0, ERR=0, SR3=1, CH=0');
  assert.deepEqual(backToBack.slice(3, 6), be24(adBi(1.25, 1, 2.5)), 'AIN1 bipolar +1.25V / 2.5V = 0xC00000');
  assert.equal(s.txn([0x40, 0xff], 3)[1] & 0x80, 0x80, 'reading DATA sets RDY=1');
  assert.deepEqual(s.txn([0x48, 0xff, 0xff], 3).slice(1), [0x40, 0x01], 'single mode transitions to Idle (MD=010)');

  /* CH1 (AIN2): Unipolar, Gain=4, Internal 1.17V ref (REFSEL=1 -> 0x0080) -> 0x1291 */
  s.send({ device: 'd', action: 'set', ain2: 0.15 });
  s.txn([0x10, 0x12, 0x91, 0x08, 0x20, 0x01], 3);
  s.advance(4000);
  const r1 = s.txn([0x40, 0xff, 0x58, 0xff, 0xff, 0xff], 3);
  assert.equal(r1[1], 0x09, 'RDY=0, SR3=1, CH=1');
  assert.deepEqual(r1.slice(3, 6), be24(adUni(0.15, 4, 1.17)));

  /* CH6 (Internal Temp) & CH7 (AVDD/6): 自动使用 gain=1 与 1.17V 内部参考 */
  s.txn([0x10, 0x07, 0x16, 0x08, 0x20, 0x01], 3);
  s.advance(4000);
  assert.deepEqual(s.txn([0x58, 0xff, 0xff, 0xff], 3).slice(1), be24(adBi((30 + 273.15) * 0.00081, 1, 1.17)));

  s.txn([0x10, 0x17, 0x17, 0x08, 0x20, 0x01], 3);
  s.advance(4000);
  assert.deepEqual(s.txn([0x58, 0xff, 0xff, 0xff], 3).slice(1), be24(adUni(3.3 / 6, 1, 1.17)));

  /* 过量程钳位置 ERR 位 */
  s.send({ device: 'd', action: 'set', ain1: 4.0 });
  s.txn([0x10, 0x00, 0x10, 0x08, 0x20, 0x01], 3);
  s.advance(4000);
  const ov = s.txn([0x40, 0xff, 0x58, 0xff, 0xff, 0xff], 3);
  assert.equal(ov[1], 0x48, 'RDY=0, ERR=1, SR3=1, CH=0');
  assert.deepEqual(ov.slice(3, 6), [0xff, 0xff, 0xff]);

  /* 32 个连续 1（4 字节 0xFF）复位全部寄存器回缺省值 */
  s.txn([0xff, 0xff, 0xff, 0xff], 3);
  assert.deepEqual(s.txn([0x48, 0xff, 0xff], 3).slice(1), [0x00, 0x0a]);
  assert.deepEqual(s.txn([0x50, 0xff, 0xff], 3).slice(1), [0x07, 0x10]);
  assert.equal(s.state().unmodeled, 0);
});

/* ================================ AT24Cxx（AT24C02..AT24C256） ================================ */
test('at24cxx: covers all 8 models with chipsBy, validates alignment and initial data', async () => {
  assert.deepEqual(at24cxx.chips, ['AT24C02', 'AT24C04', 'AT24C08', 'AT24C16', 'AT24C32', 'AT24C64', 'AT24C128', 'AT24C256']);
  assert.equal(at24cxx.chipsBy.param, 'model');
  assert.deepEqual(Object.keys(at24cxx.chipsBy.values), Object.keys(AT24CXX_MODELS));
  await assert.rejects(loadCircuit({ devices: [{ id: 'e', type: 'at24cxx', model: 'at24c04', address: 0x51, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'e', type: 'at24cxx', model: 'at24c08', address: 0x52, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'e', type: 'at24cxx', model: 'at24c16', address: 0x51, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'e', type: 'at24cxx', model: 'at24c02', data: { '0x100': 1 }, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('at24cxx: 1-byte addressing, multi-block AT24C04/08/16, page-write rollover (8/16/32/64B), sequential read & Acknowledge Polling', async () => {
  /* AT24C02：8B 页写回绕 + tWR 5ms 应答轮询 */
  const c02 = await one('at24cxx', { model: 'at24c02', address: 0x50 });
  assert.equal(c02.write(0x50, [0x06, 0x11, 0x22, 0x33, 0x44]), true);
  /* 写周期内 NACK（应答轮询） */
  assert.equal(c02.write(0x50, []), false, 'NACK during 5 ms tWR');
  c02.advance(4999);
  assert.equal(c02.write(0x50, []), false);
  c02.advance(1);
  assert.equal(c02.write(0x50, []), true, 'ACK once tWR completes');
  /* 0x06..0x07 = 0x11, 0x22；回绕到本页 0x00..0x01 = 0x33, 0x44；0x08 未受影响 */
  assert.deepEqual(c02.readReg(0x50, 0x00, 9), [0x33, 0x44, 0xff, 0xff, 0xff, 0xff, 0x11, 0x22, 0xff]);

  /* AT24C04：双块 I2C 地址 0x50/0x51，16B 页写，跨块顺序读与末地址回绕到 0 */
  const c04 = await one('at24cxx', { model: 'at24c04', address: 0x50, writeCycleUs: 0 });
  assert.equal(c04.write(0x50, [0xfe, 0xaa, 0xbb]), true);
  assert.equal(c04.write(0x51, [0x00, 0xcc, 0xdd]), true);
  assert.equal(c04.write(0x51, [0xff, 0xee]), true);
  assert.deepEqual(c04.readReg(0x50, 0xfe, 4), [0xaa, 0xbb, 0xcc, 0xdd], 'sequential read crosses block 0 -> block 1');
  assert.deepEqual(c04.readReg(0x51, 0xff, 2), [0xee, 0xff], 'sequential read wraps from 0x1FF to 0x000');

  /* AT24C16：占用 0x50..0x57 共 8 个块（2048 B） */
  const c16 = await one('at24cxx', { model: 'at24c16', address: 0x50, writeCycleUs: 0 });
  assert.equal(c16.write(0x57, [0xf0, 0x5a]), true);
  assert.deepEqual(c16.readReg(0x57, 0xf0, 1), [0x5a]);

  /* AT24C32 (32B) & AT24C256 (64B)：2 字节字地址 + 页写回绕 */
  for (const [model, page] of [['at24c32', 32], ['at24c64', 32], ['at24c128', 64], ['at24c256', 64]]) {
    const ee = await one('at24cxx', { model, address: 0x50, writeCycleUs: 0 });
    const start = page * 3 + (page - 2);
    assert.equal(ee.write(0x50, [start >> 8, start & 0xff, 0x10, 0x20, 0x30, 0x40]), true);
    const pageStart = page * 3;
    const got = ee.readReg(0x50, [pageStart >> 8, pageStart & 0xff], page + 1);
    assert.equal(got[0], 0x30, `${model}: rolled over to page offset 0`);
    assert.equal(got[1], 0x40, `${model}: rolled over to page offset 1`);
    assert.equal(got[page - 2], 0x10, `${model}: wrote page-2`);
    assert.equal(got[page - 1], 0x20, `${model}: wrote page-1`);
    assert.equal(got[page], 0xff, `${model}: next page untouched`);
  }
});

test('at24cxx: power-cycle persistence option (persist true vs false), WP pin protection and live set stimulus', async () => {
  /* persist: true 掉电保留，persist: false 掉电恢复初始内容 */
  const keep = await one('at24cxx', { model: 'at24c256', address: 0x50, persist: true, writeCycleUs: 5000, data: { '0x0000': 0x77 } });
  const reset = await one('at24cxx', { model: 'at24c32', address: 0x51, persist: false, writeCycleUs: 0, data: { '0x0000': 0x88 } });

  keep.write(0x50, [0x00, 0x10, 0xab, 0xcd]);
  keep.advance(5000);
  /* 在写周期途中掉电：进行中的写入不提交 */
  keep.write(0x50, [0x00, 0x20, 0xde]);
  keep.advance(1000);
  keep.send({ device: 'd', power: false });
  keep.send({ device: 'd', power: true });
  assert.deepEqual(keep.readReg(0x50, [0x00, 0x10], 2), [0xab, 0xcd], 'committed write survives power cycle');
  assert.deepEqual(keep.readReg(0x50, [0x00, 0x20], 1), [0xff], 'interrupted write lost on power loss');
  keep.send({ device: 'd', action: 'set', address: '0x0011', value: '0xef' });
  assert.deepEqual(keep.readReg(0x50, [0x00, 0x10], 2), [0xab, 0xef]);

  reset.write(0x51, [0x00, 0x05, 0x42]);
  assert.deepEqual(reset.readReg(0x51, [0x00, 0x05], 1), [0x42]);
  reset.send({ device: 'd', power: false });
  reset.send({ device: 'd', power: true });
  assert.deepEqual(reset.readReg(0x51, [0x00, 0x00], 6), [0x88, 0xff, 0xff, 0xff, 0xff, 0xff], 'persist=false restores initial image');

  /* WP 引脚高电平禁止写入 */
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'i2c', 'edges'], resolve: (n) => n, hw, buses: { i2c: 1 } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'ee', type: 'at24cxx', model: 'at24c02', writeCycleUs: 0, pins: { sda: 'SDA', scl: 'SCL', wp: 'WP' } }] }), port, onEvent: () => {} });
  const bus = port.i2c[0];
  port.driver('WP', 1, null);
  bus.start(); bus.connect(0x50, true); bus.write(0x02); bus.write(0x99); bus.stop();
  assert.equal(w.report().ee.state.writeProtected, true);
  assert.equal(w.report().ee.state.ignored, 1);
  bus.start(); bus.connect(0x50, true); bus.write(0x02); bus.start(); bus.connect(0x50, false);
  assert.equal(bus.read(false), 0xff); bus.stop();
  port.driver('WP', 0, null);
  bus.start(); bus.connect(0x50, true); bus.write(0x02); bus.write(0x99); bus.stop();
  bus.start(); bus.connect(0x50, true); bus.write(0x02); bus.start(); bus.connect(0x50, false);
  assert.equal(bus.read(false), 0x99); bus.stop();
});

/* ================================ LPS35HW-SPI & LSM6DS3-SPI / LSM6DSO-SPI ================================ */
test('lps35hw-spi: registered in catalog, matches I2C on modes 0 and 3, enforces IF_ADD_INC, SIM 3-wire and rejects mode 1/2', async () => {
  assert.deepEqual(compileDescriptor(lps35hwDescriptor).problems, []);
  const catalog = describeDevices();
  const i2cEntry = catalog.find((d) => d.type === 'lps35hw');
  const spiEntry = catalog.find((d) => d.type === 'lps35hw-spi');
  assert.ok(spiEntry, 'lps35hw-spi is registered');
  assert.deepEqual(spiEntry.needs, ['spi']);
  assert.deepEqual(spiEntry.chips, i2cEntry.chips);
  assert.deepEqual(spiEntry.setParams, i2cEntry.setParams);

  const w = await world([
    { id: 'i2c', type: 'lps35hw', pins: { sda: 'SDA', scl: 'SCL' }, pressure: 1005.25, temperature: 22.5 },
    { id: 'spi', type: 'lps35hw-spi', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' }, pressure: 1005.25, temperature: 22.5 },
  ]);
  /* Mode 0 与 Mode 3 都可读 WHO_AM_I */
  assert.deepEqual(w.txn([0x80 | 0x0f, 0x00], 0), [0xff, 0xb1]);
  assert.deepEqual(w.txn([0x80 | 0x0f, 0x00], 3), [0xff, 0xb1]);
  /* 开启 10 Hz + BDU */
  w.write(0x5d, [0x10, 0x22]);
  w.txn([0x10, 0x22], 0);
  w.advance(100_000);
  assert.deepEqual(w.txn([0x80 | 0x28, 0, 0, 0, 0, 0], 0).slice(1), w.readReg(0x5d, 0x28, 5));
  /* 刺激改变气压温度后再次比对（Mode 3） */
  w.send({ device: 'i2c', action: 'set', pressure: 890.5, temperature: -10.25 });
  w.send({ device: 'spi', action: 'set', pressure: 890.5, temperature: -10.25 });
  w.advance(100_000);
  assert.deepEqual(w.txn([0x80 | 0x28, 0, 0, 0, 0, 0], 3).slice(1), w.readReg(0x5d, 0x28, 5));
  assert.deepEqual(w.state('spi'), w.state('i2c'));
  /* CTRL_REG1.SIM = 1 (3 线模式) 时 SDO 不驱动；SPI 模式 1 计 unmodeled */
  w.txn([0x10, 0x23], 0);
  assert.deepEqual(w.txn([0x80 | 0x0f, 0x00], 0), [0xff, 0xff]);
  w.txn([0x10, 0x22], 0);
  assert.deepEqual(w.txn([0x80 | 0x0f, 0x00], 0), [0xff, 0xb1]);
  assert.deepEqual(w.txn([0x80 | 0x0f, 0x00], 1), [0xff, 0xff]);
  assert.equal(w.state('spi').unmodeled, 1);
});

test('lsm6ds3-spi & lsm6dso-spi: registered in catalog, match I2C across modes 0 and 3, IF_INC and stimulus changes', async () => {
  assert.deepEqual(compileDescriptor(lsm6ds3).problems, []);
  assert.deepEqual(compileDescriptor(lsm6dso).problems, []);
  const catalog = describeDevices();
  for (const base of ['lsm6ds3', 'lsm6dso']) {
    const spiEntry = catalog.find((d) => d.type === `${base}-spi`);
    assert.ok(spiEntry, `${base}-spi is registered`);
    assert.deepEqual(spiEntry.needs, ['spi']);
  }

  for (const [base, whoami] of [['lsm6ds3', 0x69], ['lsm6dso', 0x6c]]) {
    const init = { accelX: 0.5, accelY: -1.25, accelZ: 0.98, gyroX: 100, gyroY: -250.5, gyroZ: 3.3, temperature: 31.3 };
    const next = { accelX: -2.0, accelY: 0.75, accelZ: -0.5, gyroX: -50, gyroY: 40, gyroZ: 120, temperature: 5.5 };
    const w = await world([
      { id: 'i2c', type: base, pins: { sda: 'SDA', scl: 'SCL' }, ...init },
      { id: 'spi', type: `${base}-spi`, pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' }, ...init },
    ]);
    assert.deepEqual(w.txn([0x80 | 0x0f, 0x00], 0), [0xff, whoami]);
    assert.deepEqual(w.txn([0x80 | 0x0f, 0x00], 3), [0xff, whoami]);
    /* 104 Hz ±4 g / 2000 dps */
    w.write(0x6a, [0x10, 0x48, 0x4c]);
    w.txn([0x10, 0x48, 0x4c], 0);
    w.advance(30_000);
    assert.deepEqual(w.txn([0x80 | 0x20, ...Array(14).fill(0)], 0).slice(1), w.readReg(0x6a, 0x20, 14));
    w.send({ device: 'i2c', action: 'set', ...next });
    w.send({ device: 'spi', action: 'set', ...next });
    w.advance(30_000);
    assert.deepEqual(w.txn([0x80 | 0x20, ...Array(14).fill(0)], 3).slice(1), w.readReg(0x6a, 0x20, 14));
    assert.deepEqual(w.state('spi'), w.state('i2c'));
    assert.equal(w.state('spi').unmodeled, 0);
    /* 错误 SPI 模式 2 计 unmodeled */
    assert.deepEqual(w.txn([0x80 | 0x0f, 0x00], 2), [0xff, 0xff]);
    assert.equal(w.state('spi').unmodeled, 1);
  }
});

test('bit-banged SPI modes 0 and 3 both work on dual-edge [0, 3] descriptors (lps35hw-spi)', async () => {
  const bitbang = async (mode) => {
    const cpol = mode >> 1; const cpha = mode & 1;
    let t = 0;
    const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
    const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'spi', 'edges'], resolve: (n) => n, hw, buses: { spi: 0 } });
    port.powered = true;
    createWorld({ circuit: await loadCircuit({ devices: [{ id: 'p', type: 'lps35hw-spi', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' } }] }), port, onEvent: () => {} });
    port.driver('S', cpol, null);
    port.driver('C', 1, null);
    port.driver('C', 0, null);
    const xfer = (out) => {
      let got = 0; let known = true;
      for (let i = 7; i >= 0; i--) {
        const bit = (out >> i) & 1;
        if (cpha === 0) {
          port.driver('M', bit, null);
          port.driver('S', 1 - cpol, null);
          const lv = port.level('I');
          if (lv !== 0 && lv !== 1) known = false; else got = (got << 1) | lv;
          port.driver('S', cpol, null);
        } else {
          port.driver('S', 1 - cpol, null);
          port.driver('M', bit, null);
          port.driver('S', cpol, null);
          const lv = port.level('I');
          if (lv !== 0 && lv !== 1) known = false; else got = (got << 1) | lv;
        }
      }
      return known ? got : null;
    };
    const b0 = xfer(0x8f);
    const b1 = xfer(0x00);
    port.driver('C', 1, null);
    return [b0, b1];
  };
  assert.deepEqual(await bitbang(0), [null, 0xb1], 'bit-bang mode 0 keeps MISO Hi-Z on header and reads WHO_AM_I 0xB1');
  assert.deepEqual(await bitbang(3), [null, 0xb1], 'bit-bang mode 3 keeps MISO Hi-Z on header and reads WHO_AM_I 0xB1');
});

test('wave1-models-b: new device definitions satisfy catalog observations, setParams and state-type contracts', async () => {
  for (const type of ['mt6816', 'ad7793', 'at24cxx', 'lps35hw-spi', 'lsm6ds3-spi', 'lsm6dso-spi']) {
    const def = DEVICE_TYPES.get(type);
    assert.ok(def, `${type} exists`);
    const pins = Object.fromEntries(def.pins.map((p) => [p, p]));
    const port = new McuPort({
      engine: 'fixture', caps: def.needs, resolve: (n) => n,
      hw: { nowUs: () => 0, input: () => {}, adcPin: () => true, analog: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 },
      buses: { i2c: 1, spi: 1, uart: 1 },
    });
    port.powered = true;
    const circuit = await loadCircuit({ devices: [{ id: 'dev', type, pins }] });
    const state = createWorld({ circuit, port }).report().dev.state;
    const obsPaths = def.observations.map((o) => o.path);
    for (const key of Object.keys(state)) assert.ok(obsPaths.includes(key), `${type}: state "${key}" is documented in observations`);
    for (const { path, type: expectedType } of def.observations) {
      const value = state[path];
      if (value === undefined || value === null || expectedType === 'mixed') continue;
      assert.equal(Array.isArray(value) ? 'array' : typeof value, expectedType, `${type}.${path}`);
    }
    const setSpecs = typeof def.setParams === 'function' ? def.setParams({}) : def.setParams;
    const args = Object.fromEntries(Object.entries(setSpecs).map(([k, s]) => [k, s.default ?? s.min ?? (s.type === 'boolean' ? false : s.values?.[0])]));
    await loadCircuit({ devices: [{ id: 'dev', type, pins }], stimuli: [{ device: 'dev', action: 'set', ...args }] });
  }
});

/* ================================ UNO 真实第三方库真编译真仿真 E2E（ITERB_E2E=1） ================================ */
const E2E = process.env.ITERB_E2E === '1';
const UNO = { fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', i2c: { sda: 'A4', scl: 'A5' }, spi: { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10' } };
const BUSIO = 'Adafruit BusIO@1.17.4';
const SENSOR = 'Adafruit Unified Sensor@1.1.15';

async function runWave1bSketch(name, { devices, lockedLibraries, script = [], duration = '10s' }) {
  const ctx = await createContext({ quiet: true });
  const control = {};
  let output = ''; let next = 0;
  const sketch = fileURLToPath(new URL(`./sketches/w1b_${name}/`, import.meta.url));
  const r = await simulate(ctx, {
    sketch, fqbn: UNO.fqbn, platformVersion: UNO.platformVersion, lockedLibraries, duration, until: 'W1B done', control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) for (const input of script[next++].send) control.send(input);
    },
    circuit: { devices },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.equal(next, script.length, r.serial);
  return { r, lines: r.serial.split(/\r?\n/) };
}

function numbers(lines, tag) {
  const line = lines.find((l) => l.startsWith(`${tag} `));
  assert.ok(line, `no "${tag}" line in\n${lines.join('\n')}`);
  return line.slice(tag.length + 1).trim().split(/\s+/).map(Number);
}

const near = (got, want, tol, what) => assert.ok(Math.abs(got - want) <= tol, `${what}: read ${got}, expected ${want} (± ${tol})`);

/* ---------------- 1. MT6816：SimpleFOCDrivers@1.0.9（MT6816 类）---------------- */
test('UNO E2E: SimpleFOCDrivers 1.0.9 MT6816 reads 14-bit angle, even parity, No_Mag_Warning and Over_Speed over SPI', { skip: !E2E }, async () => {
  const { r, lines } = await runWave1bSketch('mt6816', {
    lockedLibraries: ['SimpleFOCDrivers@1.0.9', 'Simple FOC@2.4.0'],
    devices: [{ id: 'enc', type: 'mt6816', pins: UNO.spi, angle: 45, noMag: false, overSpeed: false }],
    script: [
      { match: /ready1\r?\n/, send: [{ device: 'enc', action: 'set', angle: 271.25, noMag: true, overSpeed: true }] },
      { match: /ready2\r?\n/, send: [{ device: 'enc', action: 'set', angle: 359.5, noMag: false, overSpeed: false }] },
    ],
  });
  const ea = mt6816Expected(45, false, false);
  assert.deepEqual(numbers(lines, 'a'), [ea.code, 0, 0, ea.reg03, ea.reg04, 0]);
  const eb = mt6816Expected(271.25, true, true);
  assert.deepEqual(numbers(lines, 'b'), [eb.code, 1, 0x08, eb.reg03, eb.reg04, 0x08]);
  const ec = mt6816Expected(359.5, false, false);
  assert.deepEqual(numbers(lines, 'c'), [ec.code, 0, 0, ec.reg03, ec.reg04, 0]);
  assert.equal(r.devices.enc.level, 'device');
  assert.equal(r.devices.enc.state.unmodeled, 0);
});

/* ---------------- 2. AD7793：NHB_AD7794@1.2.1（MIT）---------------- */
test('UNO E2E: NHB_AD7794 1.2.1 reads AD7793 ID, STATUS RDY, 3 channels and internal temp sensor over SPI', { skip: !E2E }, async () => {
  const v1 = { ain1: 1.25, ain2: 0.15, ain3: -0.1, temperature: 25 };
  const v2 = { ain1: -0.625, ain2: 0.22, ain3: 0.2, temperature: 42.5 };
  const { r, lines } = await runWave1bSketch('ad7793', {
    lockedLibraries: ['NHB_AD7794@1.2.1'],
    devices: [{ id: 'adc', type: 'ad7793', pins: UNO.spi, vref: 2.5, ...v1 }],
    script: [{ match: /ready1\r?\n/, send: [{ device: 'adc', action: 'set', ...v2 }] }],
  });
  const [id, st, mode] = numbers(lines, 'id');
  assert.equal(id & 0x0f, 0x0b, `ID lower nibble must be 0xB, got 0x${id.toString(16)}`);
  assert.equal(st & 0x88, 0x88, 'STATUS RDY=1 after begin read, SR3=1');
  assert.equal(mode, 0x4001, 'MODE in Idle (0x4000) with FS=1 after single conversion');
  for (const [tag, s] of [['v1', v1], ['v2', v2]]) {
    const [raw0, f0, raw1, , raw2, f2, tempC] = numbers(lines, tag);
    assert.equal(raw0, adBi(s.ain1, 1, 2.5), `${tag} AIN1 raw`);
    near(f0, s.ain1, 0.0005, `${tag} AIN1 V`);
    assert.equal(raw1, adUni(s.ain2, 4, 1.17), `${tag} AIN2 unipolar int-ref raw`);
    assert.equal(raw2, adBi(s.ain3, 8, 2.5), `${tag} AIN3 bipolar gain-8 raw`);
    near(f2, s.ain3, 0.0005, `${tag} AIN3 V`);
    /* NHB TempSensorRawToDegC 减 273 而非 273.15，差约 0.15 °C */
    near(tempC, s.temperature + 0.15, 0.05, `${tag} internal temp °C`);
  }
  assert.equal(r.devices.adc.level, 'device');
  assert.equal(r.devices.adc.state.unmodeled, 0);
});

/* ---------------- 3. AT24Cxx：Rob Tillaart I2C_EEPROM@1.9.4（MIT）---------------- */
test('UNO E2E: I2C_EEPROM 1.9.4 reads/writes AT24C02/04/32/256 with 1/2-byte addressing, page rollover, ACK polling and power-cycle persist', { skip: !E2E }, async () => {
  const { r, lines } = await runWave1bSketch('at24cxx', {
    lockedLibraries: ['I2C_EEPROM@1.9.4'],
    devices: [
      { id: 'ee04', type: 'at24cxx', model: 'at24c04', address: 0x50, pins: UNO.i2c },
      { id: 'ee256', type: 'at24cxx', model: 'at24c256', address: 0x52, persist: true, pins: UNO.i2c },
      { id: 'ee32', type: 'at24cxx', model: 'at24c32', address: 0x53, persist: false, pins: UNO.i2c },
      { id: 'ee02', type: 'at24cxx', model: 'at24c02', address: 0x54, pins: UNO.i2c },
    ],
    script: [
      { match: /power_off\r?\n/, send: [{ device: 'ee256', power: false }, { device: 'ee32', power: false }] },
      { match: /power_on\r?\n/, send: [{ device: 'ee256', power: true }, { device: 'ee32', power: true }, { device: 'ee256', action: 'set', address: '0x0140', value: '0x99' }] },
    ],
  });
  assert.deepEqual(numbers(lines, 'conn'), [1, 1, 1, 1]);
  assert.deepEqual(numbers(lines, 'c04'), Array.from({ length: 16 }, (_, i) => 0x20 + i), 'AT24C04 cross-block write/read');
  assert.deepEqual(numbers(lines, 'roll'), [0xa3, 0xa4, 0xff, 0xff, 0xff, 0xff, 0xa1, 0xa2, 0xff, 0xff], 'AT24C02 8-byte page write rollover');
  assert.deepEqual(numbers(lines, 'p256a'), [11, 22, 33, 44, 55, 66, 77, 88]);
  assert.deepEqual(numbers(lines, 'p32a'), [91, 92, 93, 94]);
  assert.deepEqual(numbers(lines, 'off'), [0, 0], 'powered-off EEPROMs NACK');
  assert.deepEqual(numbers(lines, 'on'), [1, 1], 'powered-on EEPROMs ACK again');
  assert.deepEqual(numbers(lines, 'p256b'), [11, 22, 33, 44, 0x99, 66, 77, 88], 'AT24C256 persist=true retains data and reflects host set');
  assert.deepEqual(numbers(lines, 'p32b'), [0xff, 0xff, 0xff, 0xff], 'AT24C32 persist=false resets on power cycle');
  assert.equal(r.devices.ee256.level, 'device');
  assert.equal(r.devices.ee256.state.unmodeled, 0);
});

/* ---------------- 4. LPS35HW-SPI：Adafruit LPS35HW@1.0.6（硬件 SPI + 软件 SPI + Mode 3）---------------- */
const l35P = (hpa) => Math.round(hpa * 4096) / 4096;
const l35T = (c) => Math.round(c * 100) / 100;

test('UNO E2E: Adafruit LPS35HW 1.0.6 reads lps35hw-spi over hardware SPI, software SPI (MODE0) and MODE3', { skip: !E2E }, async () => {
  const { r, lines } = await runWave1bSketch('lps35hw_spi', {
    lockedLibraries: ['Adafruit LPS35HW@1.0.6', BUSIO],
    devices: [
      { id: 'hw', type: 'lps35hw-spi', pins: UNO.spi, pressure: 1011.81, temperature: 26.37 },
      { id: 'sw', type: 'lps35hw-spi', pins: { cs: 'D4', mosi: 'D5', miso: 'D6', sck: 'D7' }, pressure: 995.25, temperature: 18.5 },
    ],
    script: [{ match: /ready1\r?\n/, send: [
      { device: 'hw', action: 'set', pressure: 870.06, temperature: -11.42 },
      { device: 'sw', action: 'set', pressure: 1050.75, temperature: 41.25 },
    ] }],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1, 1, 0xb1]);
  const [hp1, ht1] = numbers(lines, 'hw1'); const [hp2, ht2] = numbers(lines, 'hw2');
  const [sp1, st1] = numbers(lines, 'sw1'); const [sp2, st2] = numbers(lines, 'sw2');
  near(hp1, l35P(1011.81), 1 / 4096 + 1e-4, 'hw p1'); near(ht1, l35T(26.37), 0.01 + 1e-4, 'hw t1');
  near(hp2, l35P(870.06), 1 / 4096 + 1e-4, 'hw p2'); near(ht2, l35T(-11.42), 0.01 + 1e-4, 'hw t2');
  near(sp1, l35P(995.25), 1 / 4096 + 1e-4, 'sw p1'); near(st1, l35T(18.5), 0.01 + 1e-4, 'sw t1');
  near(sp2, l35P(1050.75), 1 / 4096 + 1e-4, 'sw p2'); near(st2, l35T(41.25), 0.01 + 1e-4, 'sw t2');
  assert.equal(r.devices.hw.level, 'device');
  assert.equal(r.devices.hw.state.unmodeled, 0);
  assert.equal(r.devices.sw.state.unmodeled, 0);
});

/* ---------------- 5. LSM6DS3-SPI & LSM6DSO-SPI：Adafruit LSM6DS@4.7.4（共享硬件 SPI + 软件 SPI + Mode 3）---------------- */
const code16 = (v, lsb) => Math.max(-32768, Math.min(32767, Math.round(v / lsb)));
const G = 9.80665; const RAD = 0.017453293;

test('UNO E2E: Adafruit LSM6DS 4.7.4 reads lsm6ds3-spi and lsm6dso-spi over shared hardware SPI and software SPI', { skip: !E2E }, async () => {
  const ds3A = { accelX: 0.5, accelY: -1.25, accelZ: 0.98, gyroX: 100, gyroY: -250.5, gyroZ: 3.3, temperature: 31.3 };
  const ds3B = { accelX: -12.5, accelY: 3, accelZ: 15.9, gyroX: 10, gyroY: -60, gyroZ: 124, temperature: -5 };
  const dsoA = { accelX: -0.75, accelY: 0.3, accelZ: 1.02, gyroX: -12.5, gyroY: 0, gyroZ: 1999, temperature: 41.7 };
  const dsoB = { accelX: 15.2, accelY: -9.9, accelZ: 0, gyroX: 60, gyroY: -124.9, gyroZ: 0.5, temperature: 0.4 };
  const { r, lines } = await runWave1bSketch('lsm6ds_spi', {
    lockedLibraries: ['Adafruit LSM6DS@4.7.4', BUSIO, SENSOR],
    devices: [
      { id: 'ds3', type: 'lsm6ds3-spi', pins: UNO.spi, ...ds3A },
      { id: 'dso', type: 'lsm6dso-spi', pins: { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D9' }, ...dsoA },
      { id: 'sw3', type: 'lsm6ds3-spi', pins: { cs: 'D4', mosi: 'D5', miso: 'D6', sck: 'D7' }, ...ds3A },
    ],
    script: [{ match: /ready1\r?\n/, send: [
      { device: 'ds3', action: 'set', ...ds3B },
      { device: 'dso', action: 'set', ...dsoB },
      { device: 'sw3', action: 'set', ...ds3B },
    ] }],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1, 1, 1, 0x69, 0x6c]);
  for (const [tag, v, aLsb, gLsb, tLsb] of [
    ['ds3_1', ds3A, 0.122, 70, 16], ['ds3_2', ds3B, 0.488, 4.375, 16],
    ['sw3_1', ds3A, 0.122, 70, 16], ['sw3_2', ds3B, 0.488, 4.375, 16],
    ['dso_1', dsoA, 0.122, 70, 256], ['dso_2', dsoB, 0.488, 4.375, 256],
  ]) {
    const [ax, ay, az, gx, gy, gz, t, axMs2, gzRad, tC] = numbers(lines, tag);
    assert.deepEqual([ax, ay, az], [code16(v.accelX * 1000, aLsb), code16(v.accelY * 1000, aLsb), code16(v.accelZ * 1000, aLsb)], `${tag} accel`);
    assert.deepEqual([gx, gy, gz], [code16(v.gyroX * 1000, gLsb), code16(v.gyroY * 1000, gLsb), code16(v.gyroZ * 1000, gLsb)], `${tag} gyro`);
    assert.equal(t, Math.round((v.temperature - 25) * tLsb), `${tag} temp`);
    near(axMs2, v.accelX * G, aLsb / 1000 * G, `${tag} accelX`);
    near(gzRad, v.gyroZ * RAD, gLsb / 1000 * RAD + 1e-5, `${tag} gyroZ`);
    near(tC, v.temperature, 1 / tLsb + 1e-4, `${tag} tempC`);
  }
  assert.equal(r.devices.ds3.level, 'device');
  assert.equal(r.devices.dso.level, 'device');
  assert.equal(r.devices.ds3.state.unmodeled, 0);
  assert.equal(r.devices.dso.state.unmodeled, 0);
  assert.equal(r.devices.sw3.state.unmodeled, 0);
});
