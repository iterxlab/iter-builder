/**
 * [INPUT]: 依赖 test/sim/described-harness 的手动时钟外设世界与 devices/described 的 ST MEMS 描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归（scripts/descriptor-pipeline 第 4 步）：ST MEMS 运动传感器族的地址、WHO_AM_I 与复位值、量程/灵敏度换算（按规格书表格独立计算）、ODR 时序、
 *           数据就绪位、地址自增规则、软复位与不建模功能的 unmodeled；每颗芯片一组，组名是设备类型。
 * [POS]: test/sim 的描述文件批量证据，npm test 必跑；预期值按各自数据手册的灵敏度表与寄存器表独立算出，不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { le16, one, u16 } from './described-harness.mjs';

const catalog = describeDevices();
const entry = (type) => catalog.find((d) => d.type === type);
const raw = (v, lsb) => u16(Math.max(-32768, Math.min(32767, Math.round(v / lsb))));

/* ================================ LSM6DS3（DocID026899 Rev 4） ================================ */
const DS3 = 0x6a;
/* 表 3：mg/LSB 与 mdps/LSB；表 5：16 LSB/°C、25 °C = 0、12 位 */
const ds3Temp = (t) => u16(Math.max(-2048, Math.min(2047, Math.round((t - 25) * 16))));

test('lsm6ds3: catalog chip, WHO_AM_I 69h, Table 16 defaults, address by SA0', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.lsm6ds3).problems, []);
  assert.deepEqual(entry('lsm6ds3').chips, ['LSM6DS3']);
  const s = await one('lsm6ds3');
  assert.deepEqual(s.readReg(DS3, 0x0f, 1), [0x69]);
  assert.deepEqual(s.readReg(DS3, 0x10, 10), [0, 0, 0x04, 0, 0, 0, 0, 0, 0x38, 0x38], 'CTRL1_XL..CTRL10_C');
  assert.deepEqual(s.readReg(DS3, 0x1e, 1), [0], 'STATUS_REG');
  assert.equal(s.read(0x6b, 1), null);
  const b = await one('lsm6ds3', { address: '0x6b' });
  assert.deepEqual(b.readReg(0x6b, 0x0f, 1), [0x69]);
});

test('lsm6ds3: power-down until ODR is written; 104 Hz accel ±4 g and gyro 2000 dps codes per Table 3; temperature per Table 5', async () => {
  const s = await one('lsm6ds3', { accelX: 0.5, accelY: -1.25, accelZ: 1, gyroX: 100, gyroY: -250.5, gyroZ: 3, temperature: 31.3 });
  s.advance(100_000);
  assert.deepEqual(s.readReg(DS3, 0x20, 14), Array(14).fill(0), 'nothing measured in power-down');
  /* Adafruit 的 begin：CTRL1_XL = 0100 10 00（104 Hz、±4 g），CTRL2_G = 0100 11 00（104 Hz、2000 dps） */
  assert.ok(s.write(DS3, [0x10, 0x48]));
  assert.ok(s.write(DS3, [0x11, 0x4c]));
  s.advance(Math.ceil(1e6 / 104) - 1);
  assert.deepEqual(s.readReg(DS3, 0x1e, 1), [0]);
  s.advance(1);
  assert.deepEqual(s.readReg(DS3, 0x1e, 1), [0x03], 'XLDA and GDA after one ODR period');
  s.advance(Math.ceil(1e6 / 52));
  assert.deepEqual(s.readReg(DS3, 0x1e, 1), [0x07], 'TDA at 52 Hz');
  const block = s.readReg(DS3, 0x20, 14);
  assert.deepEqual(block, [
    ...le16(ds3Temp(31.3)),
    ...le16(raw(100, 0.07)), ...le16(raw(-250.5, 0.07)), ...le16(raw(3, 0.07)),
    ...le16(raw(0.5, 0.000122)), ...le16(raw(-1.25, 0.000122)), ...le16(raw(1, 0.000122)),
  ]);
  assert.deepEqual(s.readReg(DS3, 0x1e, 1), [0], 'reading the outputs clears the flags');
});

test('lsm6ds3: every FS_XL / FS_G / FS_125 sensitivity and saturation', async () => {
  const s = await one('lsm6ds3', { accelX: 1.9, gyroX: 120 });
  for (const [fs, lsb] of [[0, 0.000061], [1, 0.000488], [2, 0.000122], [3, 0.000244]]) {
    s.write(DS3, [0x10, 0x40 | (fs << 2)]);
    s.advance(10_000);
    assert.deepEqual(s.readReg(DS3, 0x28, 2), le16(raw(1.9, lsb)), `FS_XL ${fs}`);
  }
  for (const [bits, lsb] of [[0x00, 0.00875], [0x04, 0.0175], [0x08, 0.035], [0x0c, 0.07], [0x02, 0.004375]]) {
    s.write(DS3, [0x11, 0x40 | bits]);
    s.advance(10_000);
    assert.deepEqual(s.readReg(DS3, 0x22, 2), le16(raw(120, lsb)), `CTRL2_G ${bits}`);
  }
  s.send({ device: 'd', action: 'set', accelX: 30, gyroX: -4000 });
  s.write(DS3, [0x10, 0x40]); s.write(DS3, [0x11, 0x42]);
  s.advance(10_000);
  assert.deepEqual([s.readReg(DS3, 0x28, 2), s.readReg(DS3, 0x22, 2)], [le16(0x7fff), le16(0x8000)], 'clamped to 16-bit two\'s complement');
});

test('lsm6ds3: IF_INC = 0 keeps the address; SW_RESET restores defaults and reads back 0', async () => {
  const s = await one('lsm6ds3');
  assert.deepEqual(s.readReg(DS3, 0x0f, 3), [0x69, 0, 0], 'auto-increment by default');
  s.write(DS3, [0x12, 0x00]);
  assert.deepEqual(s.readReg(DS3, 0x0f, 3), [0x69, 0x69, 0x69]);
  s.write(DS3, [0x10, 0x48]);
  s.write(DS3, [0x12, 0x01]);
  assert.deepEqual(s.readReg(DS3, 0x10, 3), [0, 0, 0x04]);
  assert.equal(s.state().accelRunning, false);
  assert.equal(s.state().unmodeled, 0);
});

test('lsm6ds3: FIFO, BLE, embedded functions, undefined ODR and outputs beyond 0x2D are counted unmodeled', async () => {
  const s = await one('lsm6ds3');
  s.write(DS3, [0x0a, 0x06]);
  s.write(DS3, [0x12, 0x06]);
  s.write(DS3, [0x19, 0x3c]);
  s.write(DS3, [0x10, 0xb0]);
  s.readReg(DS3, 0x4b, 1);
  assert.equal(s.state().unmodeled, 5);
  assert.equal(s.state().accelRunning, false);
});

/* ================================ LSM6DSO（DS12140 Rev 2） ================================ */
const DSO = 0x6a;
/* 表 4：256 LSB/°C、25 °C = 0、16 位 */
const dsoTemp = (t) => u16(Math.max(-32768, Math.min(32767, Math.round((t - 25) * 256))));

test('lsm6dso: catalog chip, WHO_AM_I 6Ch, Table 20 defaults (PIN_CTRL 3Fh, CTRL9_XL E0h)', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.lsm6dso).problems, []);
  assert.deepEqual(entry('lsm6dso').chips, ['LSM6DSO']);
  const s = await one('lsm6dso');
  assert.deepEqual(s.readReg(DSO, 0x0f, 1), [0x6c]);
  assert.deepEqual(s.readReg(DSO, 0x02, 1), [0x3f]);
  assert.deepEqual(s.readReg(DSO, 0x10, 10), [0, 0, 0x04, 0, 0, 0, 0, 0, 0xe0, 0x00]);
});

test('lsm6dso: Adafruit LSM6DSOX init sequence (SW_RESET, BDU, I3C_disable, 104 Hz ±4 g / 2000 dps) is fully modeled; codes per Tables 2 and 4', async () => {
  const s = await one('lsm6dso', { accelX: -0.75, accelY: 0.3, accelZ: 1.02, gyroX: -12.5, gyroY: 0, gyroZ: 1999, temperature: 41.7 });
  s.write(DSO, [0x12, 0x05]);
  s.write(DSO, [0x12, 0x44]);
  s.write(DSO, [0x18, 0xe2]);
  s.write(DSO, [0x10, 0x48]);
  s.write(DSO, [0x11, 0x4c]);
  s.advance(30_000);
  assert.deepEqual(s.readReg(DSO, 0x20, 14), [
    ...le16(dsoTemp(41.7)),
    ...le16(raw(-12.5, 0.07)), ...le16(raw(0, 0.07)), ...le16(raw(1999, 0.07)),
    ...le16(raw(-0.75, 0.000122)), ...le16(raw(0.3, 0.000122)), ...le16(raw(1.02, 0.000122)),
  ]);
  assert.equal(s.state().unmodeled, 0);
});

test('lsm6dso: BDU holds a register pair between its LSB and MSB reads; BDU = 0 updates continuously', async () => {
  const s = await one('lsm6dso', { accelX: 0.5 });
  s.write(DSO, [0x12, 0x44]);
  s.write(DSO, [0x10, 0x40]);
  s.advance(10_000);
  const [lo] = s.readReg(DSO, 0x28, 1);
  s.send({ device: 'd', action: 'set', accelX: -0.5 });
  s.advance(20_000);
  const [hi] = s.readReg(DSO, 0x29, 1);
  assert.deepEqual([lo, hi], le16(raw(0.5, 0.000061)), 'MSB still belongs to the sample whose LSB was read');
  s.advance(10_000);
  assert.deepEqual(s.readReg(DSO, 0x28, 2), le16(raw(-0.5, 0.000061)));
  s.write(DSO, [0x12, 0x04]);
  s.readReg(DSO, 0x28, 1);
  s.send({ device: 'd', action: 'set', accelX: 0.25 });
  s.advance(10_000);
  assert.deepEqual(s.readReg(DSO, 0x29, 1), [le16(raw(0.25, 0.000061))[1]], 'without BDU the MSB is the new sample');
});

test('lsm6dso: 12.5 Hz is ODR code 1 (Table 44); LPF2, CTRL9 DEN bits and HM_MODE are counted unmodeled', async () => {
  const s = await one('lsm6dso');
  s.write(DSO, [0x10, 0x10]);
  s.advance(79_999);
  assert.equal(s.readReg(DSO, 0x1e, 1)[0] & 1, 0, 'XLDA not before 80 ms (TDA comes at 52 Hz)');
  s.advance(1);
  assert.equal(s.readReg(DSO, 0x1e, 1)[0] & 1, 1);
  s.write(DSO, [0x10, 0x12]);
  s.write(DSO, [0x18, 0xe8]);
  s.write(DSO, [0x15, 0x10]);
  assert.equal(s.state().unmodeled, 3);
});

/* ================================ L3G4200D（Doc ID 17116 Rev 3） ================================ */
const L3G = 0x69;
/* 表 4：8.75 / 17.50 / 70 mdps/digit（FS 00/01/10，11 同 2000 dps） */

test('l3g4200d: catalog chip, WHO_AM_I D3h, Table 18 defaults, SDO address', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.l3g4200d).problems, []);
  assert.deepEqual(entry('l3g4200d').chips, ['L3G4200D']);
  const s = await one('l3g4200d');
  assert.deepEqual(s.readReg(L3G, 0x0f, 1), [0xd3]);
  assert.deepEqual(s.readReg(L3G, 0xa0, 6), [0x07, 0, 0, 0, 0, 0], 'CTRL_REG1..REFERENCE with SUB MSB = 1');
  assert.equal(s.read(0x68, 1), null);
  const b = await one('l3g4200d', { address: '0x68' });
  assert.deepEqual(b.readReg(0x68, 0x0f, 1), [0xd3]);
});

test('l3g4200d: SUB MSB selects auto-increment; without it the address stays', async () => {
  const s = await one('l3g4200d');
  assert.deepEqual(s.readReg(L3G, 0x20, 3), [0x07, 0x07, 0x07]);
  /* 多字节写同理 */
  assert.ok(s.write(L3G, [0xa3, 0x10, 0x00]));
  assert.deepEqual(s.readReg(L3G, 0xa3, 2), [0x10, 0x00]);
});

test('l3g4200d: Pololu enableDefault (CTRL_REG4 = 0, CTRL_REG1 = 0x6F) samples at 200 Hz; codes per Table 4 for every FS', async () => {
  const s = await one('l3g4200d', { x: 100.3, y: -45.6, z: 249.9 });
  s.advance(50_000);
  assert.deepEqual(s.readReg(L3G, 0xa8, 6), [0, 0, 0, 0, 0, 0], 'power-down: nothing measured');
  s.write(L3G, [0x23, 0x00]);
  s.write(L3G, [0x20, 0x6f]);
  s.advance(4_999);
  assert.deepEqual(s.readReg(L3G, 0x27, 1), [0]);
  s.advance(1);
  assert.deepEqual(s.readReg(L3G, 0x27, 1), [0x0f]);
  assert.deepEqual(s.readReg(L3G, 0xa8, 6), [...le16(raw(100.3, 0.00875)), ...le16(raw(-45.6, 0.00875)), ...le16(raw(249.9, 0.00875))]);
  assert.deepEqual(s.readReg(L3G, 0x27, 1), [0], 'reading X..Z clears the flags');
  s.advance(10_000);
  assert.deepEqual(s.readReg(L3G, 0x27, 1), [0xff], 'second sample over unread data sets the overrun bits');
  for (const [fs, lsb] of [[1, 0.0175], [2, 0.07], [3, 0.07]]) {
    s.write(L3G, [0x23, fs << 4]);
    s.advance(5_000);
    assert.deepEqual(s.readReg(L3G, 0xac, 2), le16(raw(249.9, lsb)), `FS ${fs}`);
  }
  s.send({ device: 'd', action: 'set', z: 3000 });
  s.advance(5_000);
  assert.deepEqual(s.readReg(L3G, 0xac, 2), le16(0x7fff), 'saturates');
  /* DR = 11：800 Hz，从下一个样本起 */
  s.write(L3G, [0x20, 0xcf]);
  s.advance(5_000);
  s.readReg(L3G, 0xa8, 6);
  s.advance(1_250);
  assert.equal(s.readReg(L3G, 0x27, 1)[0] & 0x08, 0x08);
  /* PD = 0：掉电，数据保持 */
  s.write(L3G, [0x20, 0x07]);
  assert.equal(s.state().measuring, false);
  assert.equal(s.state().unmodeled, 0);
});

test('l3g4200d: OUT_TEMP (no reference point), partial axes, BDU and FIFO are counted unmodeled', async () => {
  const s = await one('l3g4200d');
  s.readReg(L3G, 0x26, 1);
  s.write(L3G, [0x20, 0x09]);
  s.write(L3G, [0x23, 0x80]);
  s.write(L3G, [0x2e, 0x40]);
  assert.equal(s.state().unmodeled, 4);
});
