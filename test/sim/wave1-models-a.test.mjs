/**
 * [INPUT]: 依赖 src/sim/devices/described/{itg3205,icm20602,adxl346,lsm303dlhc,engine}.mjs、src/sim/devices/index.mjs、
 *          test/sim/described-harness.mjs 与公开 simulate API（test/sim/sketches/wave1_*）。
 * [OUTPUT]: Wave 1 Route A 四个描述式外设（ITG-3205、ICM-20602 I2C/SPI、ADXL346 I2C/SPI、LSM303DLHC Accel 0x19 + Mag 0x1E）的
 *           离线单元测试（npm test 必跑）与真实第三方 Arduino 库 UNO 编译仿真 E2E 集成测试（ITERB_E2E=1 启用）。
 * [POS]: test/sim 的 Wave 1 模型组 A 验收测试；因公共注册表 described/index.mjs 由集成者统一接线，
 *        本文件在未接线时通过 DEVICE_TYPES 临时注册并在 after() 恢复，接线后直接走内建注册设备。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { compileDescriptor, describedDevice, describedSpiDevice } from '../../src/sim/devices/described/engine.mjs';
import adxl346Descriptor from '../../src/sim/devices/described/adxl346.mjs';
import icm20602Descriptor from '../../src/sim/devices/described/icm20602.mjs';
import itg3205Descriptor from '../../src/sim/devices/described/itg3205.mjs';
import { lsm303dlhcAccel, lsm303dlhcMag } from '../../src/sim/devices/described/lsm303dlhc.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import { BOARDS, numbers } from './described-firmware.mjs';
import { be16, le16, one, oneSpi, s16, u16, world } from './described-harness.mjs';

const DESCRIPTORS = [itg3205Descriptor, icm20602Descriptor, adxl346Descriptor, lsm303dlhcAccel, lsm303dlhcMag];
const DEFS = DESCRIPTORS.flatMap((d) => (d.spi ? [describedDevice(d), describedSpiDevice(d)] : [describedDevice(d)]));
const temporarilyRegistered = [];

before(() => {
  for (const def of DEFS) {
    if (!DEVICE_TYPES.has(def.type)) {
      DEVICE_TYPES.set(def.type, def);
      temporarilyRegistered.push(def.type);
    }
  }
});

after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const e2eEnabled = process.env.ITERB_E2E === '1';
const clamp16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v)));
const near = (got, want, tol, label) => assert.ok(Math.abs(got - want) <= tol, `${label}: got ${got}, want ${want} (±${tol})`);

async function runWave1Sketch(name, { devices, lockedLibraries, script = [], duration = '8s' }) {
  const ctx = await createContext({ quiet: true });
  const control = {};
  const events = [];
  let output = '';
  let next = 0;
  const sketch = fileURLToPath(new URL(`./sketches/${name}/`, import.meta.url));
  const r = await simulate(ctx, {
    sketch,
    fqbn: BOARDS.uno.fqbn,
    platformVersion: BOARDS.uno.platformVersion,
    lockedLibraries,
    duration,
    until: 'WAVE1 done',
    control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) {
        for (const input of script[next++].send) control.send(input);
      }
    },
    onDeviceEvent: (e) => events.push(e),
    circuit: { devices },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.equal(next, script.length, r.serial);
  return { r, events, lines: r.serial.split(/\r?\n/) };
}

/* ========================================================================== *
 *  Descriptor compilation, pure-data JSON round-trip, and i2c-sensor inline
 * ========================================================================== */

test('wave1-models-a: all 5 descriptors are JSON-serializable, compile cleanly, declare chips and datasheet URLs', () => {
  const seenChips = new Set();
  for (const raw of DESCRIPTORS) {
    const rt = JSON.parse(JSON.stringify(raw));
    const { chip, problems } = compileDescriptor(rt);
    assert.deepEqual(problems, [], `${raw.type} compile problems`);
    assert.ok(chip, `${raw.type} compiled`);
    assert.ok(raw.chips?.length > 0, `${raw.type} declares chips`);
    for (const c of raw.chips) {
      assert.equal(seenChips.has(c), false, `duplicate chip ${c}`);
      seenChips.add(c);
    }
    assert.ok(raw.datasheet?.length > 0);
    for (const ds of raw.datasheet) {
      assert.match(ds.url ?? '', /^https?:\/\//, `${raw.type} datasheet url`);
      assert.ok(ds.version && ds.sections?.length > 0, `${raw.type} datasheet metadata`);
    }
  }
});

test('wave1-models-a: all I2C descriptors work directly via inline i2c-sensor without registry changes', async () => {
  const w = await world([
    { id: 'itg', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor: itg3205Descriptor, values: { x: 100, y: -50, z: 25, temperature: 35 } },
    { id: 'icm', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor: icm20602Descriptor, address: 0x69, values: { accelZ: 1 } },
    { id: 'adx', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor: adxl346Descriptor, values: { z: 1 } },
    { id: 'acc', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor: lsm303dlhcAccel, values: { z: 1 } },
    { id: 'mag', type: 'i2c-sensor', pins: { sda: 'SDA', scl: 'SCL' }, descriptor: lsm303dlhcMag, values: { x: 0.5, y: 0, z: 0.5 } },
  ]);
  assert.deepEqual(w.readReg(0x68, 0x00, 1), [0x68], 'ITG-3205 WHO_AM_I');
  assert.deepEqual(w.readReg(0x69, 0x75, 1), [0x12], 'ICM-20602 WHO_AM_I at 0x69');
  assert.deepEqual(w.readReg(0x53, 0x00, 1), [0xe6], 'ADXL346 DEVID');
  assert.deepEqual(w.readReg(0x19, 0x0f, 1), [0x33], 'LSM303DLHC accel WHO_AM_I_A');
  assert.deepEqual(w.readReg(0x1e, 0x0a, 3), [0x48, 0x34, 0x33], 'LSM303DLHC mag IRA/B/C');
});

/* ========================================================================== *
 *  1. ITG-3205 offline unit tests
 * ========================================================================== */

test('itg3205: reset values, address 0x68/0x69, scale factors (14.375 LSB/dps & temp), stimulus change, standby & H_RESET', async () => {
  const s = await one('itg3205', { address: 0x69, x: 143.75, y: -287.5, z: 500, temperature: 35 });
  assert.equal(s.readReg(0x68, 0x00, 1), null, 'absent 0x68 NACKs');
  assert.deepEqual(s.readReg(0x69, 0x00, 1), [0x68], 'WHO_AM_I');
  assert.deepEqual(s.readReg(0x69, 0x15, 3), [0x00, 0x00, 0x00], 'SMPLRT_DIV/DLPF_FS/INT_CFG reset 0');
  assert.deepEqual(s.readReg(0x69, 0x3e, 1), [0x00], 'PWR_MGM resets awake');
  assert.equal(s.state().measuring, true);

  /* 100 Hz: DLPF_CFG = 3 (1 kHz), FS_SEL = 3 (±2000 dps), SMPLRT_DIV = 9 -> period 10 ms */
  s.write(0x69, [0x15, 9]);
  s.write(0x69, [0x16, 0x1b]);
  s.advance(9999);
  assert.equal(s.state().measurements, 0);
  s.advance(1);
  assert.equal(s.state().measurements, 1);
  assert.deepEqual(s.readReg(0x69, 0x1a, 1), [0x05], 'INT_STATUS ITG_RDY | RAW_DATA_RDY');
  assert.deepEqual(s.readReg(0x69, 0x1a, 1), [0x00], 'INT_STATUS cleared on read');

  const raw1 = s.readReg(0x69, 0x1b, 8);
  assert.deepEqual(raw1, [
    ...be16(u16(-13200)), // 35 °C -> -13200
    ...be16(u16(Math.round(143.75 * 14.375))),
    ...be16(u16(Math.round(-287.5 * 14.375))),
    ...be16(u16(Math.round(500 * 14.375))),
  ]);

  /* Dynamic stimulus change + X-axis standby freezes X while Y/Z/temp update */
  s.write(0x69, [0x3e, 0x21]); // STBY_XG = 1, CLK_SEL = 1
  s.send({ device: 'd', action: 'set', x: -1000, y: 100, z: -200, temperature: 25 });
  s.advance(10_000);
  const raw2 = s.readReg(0x69, 0x1b, 8);
  assert.deepEqual(raw2, [
    ...be16(u16(-16000)), // 25 °C -> (25 - 35)*280 - 13200 = -16000
    ...be16(u16(Math.round(143.75 * 14.375))), // X held by STBY_XG
    ...be16(u16(Math.round(100 * 14.375))),
    ...be16(u16(Math.round(-200 * 14.375))),
  ]);

  /* Sleep stops sampling; H_RESET restores defaults and resumes sampling */
  s.write(0x69, [0x3e, 0x40]);
  assert.equal(s.state().measuring, false);
  const beforeSleep = s.state().measurements;
  s.advance(50_000);
  assert.equal(s.state().measurements, beforeSleep);

  s.write(0x69, [0x3e, 0x80]); // H_RESET
  assert.deepEqual(s.readReg(0x69, 0x15, 2), [0x00, 0x00]);
  assert.deepEqual(s.readReg(0x69, 0x3e, 1), [0x00]);
  assert.equal(s.state().measuring, true);
  assert.equal(s.state().unmodeled, 0);

  /* Reserved FS_SEL != 3 and CLK_SEL = 6 count unmodeled */
  s.write(0x69, [0x16, 0x03]);
  s.write(0x69, [0x3e, 0x06]);
  assert.equal(s.state().unmodeled, 2);
});

/* ========================================================================== *
 *  2. ICM-20602 offline unit tests (I2C + SPI parity)
 * ========================================================================== */

test('icm20602: reset values (WHO_AM_I 0x12, PWR_MGMT_1 0x41 sleep, CONFIG 0x80), wake, ranges, temp (326.8/25), I2C & SPI parity', async () => {
  const w = await world([
    { id: 'i2c', type: 'icm20602', pins: { sda: 'SDA', scl: 'SCL' }, accelX: 0.5, accelY: -0.75, accelZ: 1.0, gyroX: 100, gyroY: -50, gyroZ: 25, temperature: 35 },
    { id: 'spi', type: 'icm20602-spi', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' }, accelX: 0.5, accelY: -0.75, accelZ: 1.0, gyroX: 100, gyroY: -50, gyroZ: 25, temperature: 35 },
  ]);

  const R = 0x80;
  const bothWrite = (reg, bytes) => {
    w.write(0x68, [reg, ...bytes]);
    w.txn([reg, ...bytes], 0);
  };
  const bothRead = (reg, n) => {
    const a = w.readReg(0x68, reg, n);
    const b = w.txn([R | reg, ...Array(n).fill(0)], 0).slice(1);
    assert.deepEqual(b, a, `I2C vs SPI parity reg 0x${reg.toString(16)}`);
    return a;
  };

  assert.deepEqual(bothRead(0x75, 1), [0x12], 'WHO_AM_I = 0x12');
  assert.deepEqual(bothRead(0x6b, 1), [0x41], 'PWR_MGMT_1 resets to 0x41 (SLEEP + CLKSEL=1)');
  assert.deepEqual(bothRead(0x1a, 1), [0x80], 'CONFIG resets to 0x80');
  assert.equal(w.state('i2c').measuring, false);
  w.advance(20_000);
  assert.equal(w.state('i2c').measurements, 0, 'sleeping chip does not sample');

  /* Wake up, 100 Hz (DLPF=3, SMPLRT_DIV=9), default ±2g / ±250 dps */
  bothWrite(0x1a, [0x83]);
  bothWrite(0x19, [9]);
  bothWrite(0x6b, [0x01]);
  assert.equal(w.state('i2c').measuring, true);
  w.advance(10_000);
  assert.deepEqual(bothRead(0x3a, 1), [0x01], 'INT_STATUS DATA_RDY_INT');
  assert.deepEqual(bothRead(0x3a, 1), [0x00], 'INT_STATUS cleared on read');

  const d1 = bothRead(0x3b, 14);
  assert.deepEqual(d1, [
    ...be16(u16(clamp16(0.5 * 16384))),
    ...be16(u16(clamp16(-0.75 * 16384))),
    ...be16(u16(clamp16(1.0 * 16384))),
    ...be16(u16(clamp16((35 - 25) * 326.8))),
    ...be16(u16(clamp16(100 * 131))),
    ...be16(u16(clamp16(-50 * 131))),
    ...be16(u16(clamp16(25 * 131))),
  ]);

  /* Switch to ±16g (2048 LSB/g), ±2000 dps (16.4 LSB/dps) and inject new stimuli */
  bothWrite(0x1c, [0x18]);
  bothWrite(0x1b, [0x18]);
  for (const id of ['i2c', 'spi']) {
    w.send({ device: id, action: 'set', accelX: -8.5, accelY: 12.25, accelZ: 0.25, gyroX: -1500, gyroY: 800, gyroZ: -250.5, temperature: -10 });
  }
  w.advance(10_000);
  const d2 = bothRead(0x3b, 14);
  assert.deepEqual(d2, [
    ...be16(u16(clamp16(-8.5 * 2048))),
    ...be16(u16(clamp16(12.25 * 2048))),
    ...be16(u16(clamp16(0.25 * 2048))),
    ...be16(u16(clamp16((-10 - 25) * 326.8))),
    ...be16(u16(clamp16(-1500 * 16.4))),
    ...be16(u16(clamp16(800 * 16.4))),
    ...be16(u16(clamp16(-250.5 * 16.4))),
  ]);

  /* DEVICE_RESET returns to sleep 0x41 */
  bothWrite(0x6b, [0x80]);
  assert.deepEqual(bothRead(0x6b, 1), [0x41]);
  assert.equal(w.state('i2c').measuring, false);
  assert.deepEqual(w.state('spi'), w.state('i2c'));
  assert.equal(w.state('i2c').unmodeled, 0);

  /* Unmodeled CYCLE / GYRO_CYCLE and wrong SPI mode */
  w.write(0x68, [0x6b, 0x21]);
  w.write(0x68, [0x1e, 0x80]);
  assert.equal(w.state('i2c').unmodeled, 2);
  w.txn([R | 0x75, 0x00], 3);
  assert.equal(w.state('spi').unmodeled, 1);
});

/* ========================================================================== *
 *  3. ADXL346 offline unit tests (I2C + SPI parity)
 * ========================================================================== */

test('adxl346: DEVID 0xE6, ORIENT_CONF 0x25, τ + 1.1 ms turn-on, full-res/10-bit/offsets, I2C & SPI Mode 3 parity', async () => {
  const w = await world([
    { id: 'i2c', type: 'adxl346', pins: { sda: 'SDA', scl: 'SCL' }, x: -2.5, y: 0.5, z: 1.0 },
    { id: 'spi', type: 'adxl346-spi', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' }, x: -2.5, y: 0.5, z: 1.0 },
  ]);
  const R = 0x80; const MB = 0x40;
  const bothWrite = (reg, bytes) => {
    w.write(0x53, [reg, ...bytes]);
    w.txn([(bytes.length > 1 ? MB : 0) | reg, ...bytes], 3);
  };
  const bothRead = (reg, n) => {
    const a = w.readReg(0x53, reg, n);
    const b = w.txn([R | (n > 1 ? MB : 0) | reg, ...Array(n).fill(0)], 3).slice(1);
    assert.deepEqual(b, a, `ADXL346 I2C vs SPI parity reg 0x${reg.toString(16)}`);
    return a;
  };

  assert.deepEqual(bothRead(0x00, 1), [0xe6], 'DEVID = 0xE6');
  assert.deepEqual(bothRead(0x2c, 1), [0x0a], 'BW_RATE = 0x0A (100 Hz)');
  assert.deepEqual(bothRead(0x30, 1), [0x02], 'INT_SOURCE = 0x02 (Watermark)');
  assert.deepEqual(bothRead(0x3a, 3), [0x00, 0x25, 0x00], 'TAP_SIGN 0x00, ORIENT_CONF 0x25, Orient 0x00');

  bothWrite(0x31, [0x0b]); // FULL_RES, ±16g (256 LSB/g)
  bothWrite(0x2d, [0x08]); // POWER_CTL Measure = 1
  w.advance(11_099);
  assert.deepEqual(bothRead(0x30, 1), [0x02], 'no sample before τ + 1.1 ms');
  w.advance(1);
  assert.deepEqual(bothRead(0x30, 1), [0x82], 'DATA_READY | Watermark at 11.1 ms');
  assert.deepEqual(bothRead(0x32, 6), [...le16(u16(-640)), ...le16(u16(128)), ...le16(u16(256))]);
  assert.deepEqual(bothRead(0x30, 1), [0x02], 'reading DATA clears DATA_READY');

  /* Stimulus change + offsets (15.6 mg/LSB) */
  for (const id of ['i2c', 'spi']) w.send({ device: id, action: 'set', x: 1.5, y: -3.0, z: 0.75 });
  bothWrite(0x1e, [10, 0, 0xfb]); // +10, 0, -5
  w.advance(20_000);
  assert.deepEqual(bothRead(0x30, 1), [0x83], 'unread sample sets Overrun');
  assert.deepEqual(bothRead(0x32, 6), [
    ...le16(u16(Math.round((1.5 + 10 * 0.0156) * 256))),
    ...le16(u16(Math.round(-3.0 * 256))),
    ...le16(u16(Math.round((0.75 - 5 * 0.0156) * 256))),
  ]);
  assert.deepEqual(w.state('spi'), w.state('i2c'));
  assert.equal(w.state('i2c').unmodeled, 0);

  /* ORIENT_CONF INT_ORIENT = 1 counts unmodeled */
  w.write(0x53, [0x3b, 0xa5]);
  assert.equal(w.state('i2c').unmodeled, 1);
});

/* ========================================================================== *
 *  4. LSM303DLHC offline unit tests (Accel 0x19 + Mag 0x1E on shared I2C bus)
 * ========================================================================== */

test('lsm303dlhc: accel (0x19) SUB MSB auto-increment, 12-bit left-justified ranges/BDU & mag (0x1E) X-Z-Y, gains, rollover & single mode', async () => {
  const w = await world([
    { id: 'acc', type: 'lsm303dlhc-accel', pins: { sda: 'SDA', scl: 'SCL' }, x: 0.5, y: -1.0, z: 0.98 },
    { id: 'mag', type: 'lsm303dlhc-mag', pins: { sda: 'SDA', scl: 'SCL' }, x: 0.5, y: -0.25, z: 0.4 },
  ]);

  /* Accel reset values & SUB MSB=0 vs MSB=1 */
  assert.deepEqual(w.readReg(0x19, 0x0f, 1), [0x33], 'WHO_AM_I_A');
  assert.deepEqual(w.readReg(0x19, 0x20, 1), [0x07], 'CTRL_REG1_A resets 0x07');
  assert.deepEqual(w.readReg(0x19, 0x20, 2), [0x07, 0x07], 'SUB MSB=0 holds pointer');
  assert.deepEqual(w.readReg(0x19, 0xa0, 2), [0x07, 0x00], 'SUB MSB=1 auto-increments');

  /* Enable accel at 100 Hz (0x57), ±2g (1 mg/LSB, 12-bit left-justified) */
  w.write(0x19, [0x20, 0x57]);
  w.advance(10_000);
  assert.deepEqual(w.readReg(0x19, 0x27, 1), [0x0f], 'STATUS_REG_A ZYXDA | X/Y/ZDA');
  const a1 = w.readReg(0x19, 0x28 | 0x80, 6);
  const to12 = (bytes, i) => s16(bytes[i] | (bytes[i + 1] << 8)) >> 4;
  assert.deepEqual([to12(a1, 0), to12(a1, 2), to12(a1, 4)], [500, -1000, 980]);
  assert.deepEqual(w.readReg(0x19, 0x27, 1), [0x00], 'reading OUT_X/Y/Z_H clears STATUS_REG_A');

  /* Accel ±8g (4 mg/LSB) + BDU + stimulus change */
  w.write(0x19, [0x23, 0xa8]); // BDU=1, FS=10 (±8g), HR=1
  w.send({ device: 'acc', action: 'set', x: -3.2, y: 6.4, z: 0.4 });
  w.advance(10_000);
  const a2 = w.readReg(0x19, 0x28 | 0x80, 6);
  assert.deepEqual([to12(a2, 0), to12(a2, 2), to12(a2, 4)], [-800, 1600, 100]);

  /* Mag reset values, IDs, pointer rollover 0x0C -> 0x00 */
  assert.deepEqual(w.readReg(0x1e, 0x00, 3), [0x10, 0x20, 0x03], 'CRA 0x10, CRB 0x20, MR 0x03');
  assert.deepEqual(w.readReg(0x1e, 0x0a, 4), [0x48, 0x34, 0x33, 0x10], 'IRA/B/C then rollover 0x0C -> 0x00');
  assert.deepEqual(w.readReg(0x1e, 0x0f, 1), [0x3c], 'WHO_AM_I_M = 0x3C');

  /* Continuous mode at 75 Hz (CRA = 0x18), ±1.3 G (XY 1100, Z 980 LSB/G) */
  w.write(0x1e, [0x00, 0x18]);
  w.write(0x1e, [0x02, 0x00]);
  w.advance(14_000);
  assert.deepEqual(w.readReg(0x1e, 0x09, 1), [0x01], 'SR_REG_M DRDY = 1');
  /* Read 7 bytes starting at 0x03: X_H, X_L, Z_H, Z_L, Y_H, Y_L, then rollover -> X_H! */
  const m1 = w.readReg(0x1e, 0x03, 7);
  assert.deepEqual(m1.slice(0, 6), [
    ...be16(u16(Math.round(0.5 * 1100))),
    ...be16(u16(Math.round(0.4 * 980))),
    ...be16(u16(Math.round(-0.25 * 1100))),
  ]);
  assert.equal(m1[6], m1[0], 'pointer rolls back 0x08 -> 0x03');
  assert.deepEqual(w.readReg(0x1e, 0x09, 1), [0x02], 'partial read of 7th byte re-locks LOCK; DRDY was cleared at 0x08');

  /* Single-conversion mode + overflow (-4096 = 0xF000) + stimulus change */
  w.write(0x1e, [0x01, 0x80]); // ±4.0 G: XY 450, Z 400
  w.send({ device: 'mag', action: 'set', x: -1.5, y: 10.0, z: 0.75 });
  w.write(0x1e, [0x02, 0x01]); // Single-conversion (also unlocks)
  w.advance(5000);
  assert.deepEqual(w.readReg(0x1e, 0x02, 1), [0x03], 'single-conversion returns MR_REG_M to 0x03 sleep');
  const m2 = w.readReg(0x1e, 0x03, 6);
  assert.deepEqual(m2, [
    ...be16(u16(Math.round(-1.5 * 450))),
    ...be16(u16(Math.round(0.75 * 400))),
    ...be16(0xf000), // Y = 10.0 G * 450 = 4500 > 2047 -> overflow -4096
  ]);

  assert.equal(w.state('acc').unmodeled, 0);
  assert.equal(w.state('mag').unmodeled, 0);
});

/* ========================================================================== *
 *  Real Arduino Third-Party Library E2E Integration Tests (ITERB_E2E=1)
 * ========================================================================== */

test('UNO E2E: DFRobot_ITG3200@2.0.0 drives itg3205 over I2C with dynamic stimuli', { skip: !e2eEnabled }, async () => {
  const first = { x: 143.75, y: -287.5, z: 500, temperature: 25 };
  const second = { x: -450.5, y: 1200.25, z: -12.5, temperature: 42.5 };
  const { r, lines } = await runWave1Sketch('wave1_itg3205', {
    lockedLibraries: ['DFRobot_ITG3200@2.0.0'],
    devices: [{ id: 'part', type: 'itg3205', pins: BOARDS.uno.i2c, ...first }],
    script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', ...second }] }],
  });
  assert.deepEqual(numbers(lines, 'id'), [0x68, -1]);
  assert.deepEqual(numbers(lines, 'cfg'), [9, 3, 3, 1, 1]);
  for (const [tag, v] of [['v1', first], ['v2', second]]) {
    const [rx, ry, rz, gx, gy, gz, temp] = numbers(lines, tag);
    assert.deepEqual([rx, ry, rz], [Math.round(v.x * 14.375), Math.round(v.y * 14.375), Math.round(v.z * 14.375)], `${tag} raw`);
    near(gx, v.x, 1 / 14.375 + 1e-2, `${tag} gx`);
    near(gy, v.y, 1 / 14.375 + 1e-2, `${tag} gy`);
    near(gz, v.z, 1 / 14.375 + 1e-2, `${tag} gz`);
    near(temp, v.temperature, 1 / 280 + 1e-2, `${tag} temp`);
  }
  assert.deepEqual(numbers(lines, 'reset'), [0, 0]);
  assert.equal(r.devices.part.level, 'device');
  assert.equal(r.devices.part.state.unmodeled, 0);
});

test('UNO E2E: MPU9250_WE@1.2.17 drives icm20602 over I2C with range switching and dynamic stimuli', { skip: !e2eEnabled }, async () => {
  const first = { accelX: 0.5, accelY: -0.75, accelZ: 0.98, gyroX: 100, gyroY: -50.5, gyroZ: 25, temperature: 32.5 };
  const second = { accelX: -5.25, accelY: 3.5, accelZ: -0.75, gyroX: -620, gyroY: 450.5, gyroZ: 12.25, temperature: -5.0 };
  const { r, lines } = await runWave1Sketch('wave1_icm20602_i2c', {
    lockedLibraries: ['MPU9250_WE@1.2.17'],
    devices: [{ id: 'part', type: 'icm20602', pins: BOARDS.uno.i2c, ...first }],
    script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', ...second }] }],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1, 0, 0x12, 0x41, 0x80]);
  for (const [tag, v, aLsb, gLsb] of [['v1', first, 16384, 131], ['v2', second, 4096, 32.8]]) {
    const [ax, ay, az, gx, gy, gz, rt, axg, gzd, tc] = numbers(lines, tag);
    assert.deepEqual([ax, ay, az], [clamp16(v.accelX * aLsb), clamp16(v.accelY * aLsb), clamp16(v.accelZ * aLsb)], `${tag} accel raw`);
    assert.deepEqual([gx, gy, gz], [clamp16(v.gyroX * gLsb), clamp16(v.gyroY * gLsb), clamp16(v.gyroZ * gLsb)], `${tag} gyro raw`);
    assert.equal(rt, clamp16((v.temperature - 25) * 326.8), `${tag} temp raw`);
    near(axg, v.accelX, 1 / aLsb + 1e-3, `${tag} accelX g`);
    near(gzd, v.gyroZ, Math.abs(v.gyroZ) * 0.002 + 1 / gLsb + 1e-2, `${tag} gyroZ dps`);
    near(tc, v.temperature, 1 / 326.8 + 1e-2, `${tag} temp C`);
  }
  assert.equal(r.devices.part.level, 'device');
  assert.equal(r.devices.part.state.unmodeled, 0);
});

test('UNO E2E: MPU9250_WE@1.2.17 drives icm20602-spi over hardware SPI with dynamic stimuli', { skip: !e2eEnabled }, async () => {
  const first = { accelX: -1.25, accelY: 2.5, accelZ: 0.5, gyroX: -200, gyroY: 120.5, gyroZ: 300, temperature: 28.0 };
  const second = { accelX: 3.0, accelY: -2.0, accelZ: -1.5, gyroX: 400, gyroY: -350, gyroZ: -50, temperature: 55.0 };
  const { r, lines } = await runWave1Sketch('wave1_icm20602_spi', {
    lockedLibraries: ['MPU9250_WE@1.2.17'],
    devices: [{ id: 'part', type: 'icm20602-spi', pins: BOARDS.uno.spi, ...first }],
    script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', ...second }] }],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1, 0x12]);
  for (const [tag, v] of [['v1', first], ['v2', second]]) {
    const [ax, ay, az, gx, gy, gz, rt] = numbers(lines, tag);
    assert.deepEqual([ax, ay, az], [clamp16(v.accelX * 8192), clamp16(v.accelY * 8192), clamp16(v.accelZ * 8192)], `${tag} spi accel`);
    assert.deepEqual([gx, gy, gz], [clamp16(v.gyroX * 65.5), clamp16(v.gyroY * 65.5), clamp16(v.gyroZ * 65.5)], `${tag} spi gyro`);
    assert.equal(rt, clamp16((v.temperature - 25) * 326.8), `${tag} spi temp`);
  }
  assert.equal(r.devices.part.level, 'device');
  assert.equal(r.devices.part.state.unmodeled, 0);
});

test('UNO E2E: SparkFun ADXL345@1.0.0 drives adxl346 over I2C (DEVID 0xE6) with offsets and dynamic stimuli', { skip: !e2eEnabled }, async () => {
  const { r, lines } = await runWave1Sketch('wave1_adxl346_i2c', {
    lockedLibraries: ['SparkFun ADXL345 Arduino Library@1.0.0'],
    devices: [{ id: 'part', type: 'adxl346', pins: BOARDS.uno.i2c, x: -1.5, y: 0.25, z: 1.0 }],
    script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', x: 3.5, y: -1.25, z: 0.5 }] }],
  });
  assert.deepEqual(numbers(lines, 'id'), [0xe6, 0x25, -1]);
  assert.match(r.serial, /source 83\r?\n/);
  assert.deepEqual(numbers(lines, 'v1'), [-384, 64, 256]);
  assert.match(r.serial, /after 2\r?\n/);
  assert.deepEqual(numbers(lines, 'v2'), [896, -320, 128]);
  assert.deepEqual(numbers(lines, 'v3'), [Math.round((3.5 + 10 * 0.0156) * 256), -320, Math.round((0.5 - 5 * 0.0156) * 256)]);
  assert.equal(r.devices.part.level, 'device');
  assert.equal(r.devices.part.state.unmodeled, 0);
});

test('UNO E2E: SparkFun ADXL345@1.0.0 drives adxl346-spi over hardware SPI (DEVID 0xE6) with dynamic stimuli', { skip: !e2eEnabled }, async () => {
  const { r, lines } = await runWave1Sketch('wave1_adxl346_spi', {
    lockedLibraries: ['SparkFun ADXL345 Arduino Library@1.0.0'],
    devices: [{ id: 'part', type: 'adxl346-spi', pins: BOARDS.uno.spi, x: -1.5, y: 0.5, z: 1.0 }],
    script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', x: 4.5, y: -2.25, z: 0.75 }] }],
  });
  assert.deepEqual(numbers(lines, 'id'), [0xe6, 0x25]);
  assert.deepEqual(numbers(lines, 'v1'), [-192, 64, 128], '10-bit ±4g = 128 LSB/g');
  assert.deepEqual(numbers(lines, 'v2'), [1152, -576, 192], 'full-res ±16g = 256 LSB/g');
  assert.equal(r.devices.part.level, 'device');
  assert.equal(r.devices.part.state.unmodeled, 0);
});

test('UNO E2E: Adafruit LSM303DLHC@1.0.4 drives lsm303dlhc-accel (0x19) + lsm303dlhc-mag (0x1E) with dynamic stimuli', { skip: !e2eEnabled }, async () => {
  const { r, lines } = await runWave1Sketch('wave1_lsm303dlhc', {
    lockedLibraries: ['Adafruit LSM303DLHC@1.0.4', 'Adafruit Unified Sensor@1.1.15'],
    devices: [
      { id: 'acc', type: 'lsm303dlhc-accel', pins: BOARDS.uno.i2c, x: 0.5, y: -0.25, z: 1.0 },
      { id: 'mag', type: 'lsm303dlhc-mag', pins: BOARDS.uno.i2c, x: 0.5, y: -0.3, z: 0.4 },
    ],
    script: [{
      match: /ready1\r?\n/,
      send: [
        { device: 'acc', action: 'set', x: -0.75, y: 1.25, z: 0.125 },
        { device: 'mag', action: 'set', x: -2.1, y: 1.5, z: -0.8 },
      ],
    }],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1, 1]);
  const v1 = numbers(lines, 'v1');
  assert.deepEqual(v1.slice(0, 5), [1, 1, 500, -250, 1000]);
  near(v1[5], 0.5 * 9.80665, 0.02, 'v1 accel X m/s2');
  assert.deepEqual(v1.slice(6, 9), [Math.round(0.5 * 1100), Math.round(-0.3 * 1100), Math.round(0.4 * 980)]);
  near(v1[9], 50.0, 0.2, 'v1 mag X uT');
  near(v1[10], 40.0, 0.2, 'v1 mag Z uT');

  const v2 = numbers(lines, 'v2');
  assert.deepEqual(v2.slice(0, 5), [1, 1, -750, 1250, 125]);
  near(v2[5], -0.75 * 9.80665, 0.02, 'v2 accel X m/s2');
  assert.deepEqual(v2.slice(6, 9), [Math.round(-2.1 * 450), Math.round(1.5 * 450), Math.round(-0.8 * 400)]);
  near(v2[9], -210.0, 0.5, 'v2 mag X uT');
  near(v2[10], -80.0, 0.5, 'v2 mag Z uT');

  assert.equal(r.devices.acc.level, 'device');
  assert.equal(r.devices.mag.level, 'device');
  assert.equal(r.devices.acc.state.unmodeled, 0);
  assert.equal(r.devices.mag.state.unmodeled, 0);
});

test('UNO E2E: Pololu LSM303@3.0.1 auto-detects and drives lsm303dlhc-accel + lsm303dlhc-mag with dynamic stimuli', { skip: !e2eEnabled }, async () => {
  const { r, lines } = await runWave1Sketch('wave1_lsm303dlhc_pololu', {
    lockedLibraries: ['LSM303@3.0.1'],
    devices: [
      { id: 'acc', type: 'lsm303dlhc-accel', pins: BOARDS.uno.i2c, x: 0.25, y: -0.5, z: 0.98 },
      { id: 'mag', type: 'lsm303dlhc-mag', pins: BOARDS.uno.i2c, x: 0.4, y: 0.2, z: -0.5 },
    ],
    script: [{
      match: /ready1\r?\n/,
      send: [
        { device: 'acc', action: 'set', x: -1.2, y: 0.75, z: -0.25 },
        { device: 'mag', action: 'set', x: -0.6, y: 0.8, z: 0.25 },
      ],
    }],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1, 1], 'Pololu LSM303 auto-detected device_DLHC');
  assert.deepEqual(numbers(lines, 'v1'), [250, -500, 980, Math.round(0.4 * 1100), Math.round(0.2 * 1100), Math.round(-0.5 * 980)]);
  assert.deepEqual(numbers(lines, 'v2'), [-1200, 750, -250, Math.round(-0.6 * 1100), Math.round(0.8 * 1100), Math.round(0.25 * 980)]);
  assert.equal(r.devices.acc.state.unmodeled, 0);
  assert.equal(r.devices.mag.state.unmodeled, 0);
});
