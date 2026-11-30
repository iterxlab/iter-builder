/** Magnetometer descriptors against their datasheets; expected codes from the datasheet sensitivity tables, not from the model. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { one } from './described-harness.mjs';

const s16 = (lo, hi) => { const v = (hi << 8) | lo; return v & 0x8000 ? v - 65536 : v; };
const A = 0x2c;

test('qmc5883p: chips, compiles, CHIPID 80H at fixed 0x2C, suspend after POR (no data)', async () => {
  assert.deepEqual(DESCRIPTORS.qmc5883p.chips, ['QMC5883P', 'QMC5883P-TR']);
  assert.deepEqual(compileDescriptor(DESCRIPTORS.qmc5883p).problems, []);
  const s = await one('qmc5883p');
  s.advance(250);
  assert.deepEqual(s.readReg(A, 0x00, 1), [0x80]);
  assert.deepEqual(s.readReg(A, 0x0a, 2), [0, 0]);
  s.advance(200_000);
  assert.deepEqual(s.readReg(A, 0x09, 1), [0], 'suspend: no measurement');
});

test('qmc5883p: normal mode at ODR, sensitivity per RNG, little-endian two\'s complement, DRDY and OVFL clear on read', async () => {
  const s = await one('qmc5883p', { x: 0.5, y: -1.2, z: 2.2 });
  s.advance(250);
  s.write(A, [0x0b, 0x08]); // ±8 G
  s.write(A, [0x0a, 0x0d]); // ODR 200 Hz, normal
  s.advance(4_900);
  assert.deepEqual(s.readReg(A, 0x09, 1), [0], 'first data after one 5 ms ODR period');
  s.advance(100);
  assert.deepEqual(s.readReg(A, 0x09, 1), [1]);
  assert.deepEqual(s.readReg(A, 0x09, 1), [0], 'reading the status clears DRDY');
  const b = s.readReg(A, 0x01, 6);
  assert.deepEqual([s16(b[0], b[1]), s16(b[2], b[3]), s16(b[4], b[5])], [1875, -4500, 8250]);
  s.write(A, [0x0b, 0x0c]); // ±2 G: 15000 LSB/G → 2.2 G saturates at 32767, overflow beyond ±30000
  s.advance(5_000);
  const st = s.readReg(A, 0x09, 1)[0];
  assert.equal(st, 0x03, 'DRDY and OVFL');
  const c = s.readReg(A, 0x01, 6);
  assert.deepEqual([s16(c[0], c[1]), s16(c[2], c[3]), s16(c[4], c[5])], [7500, -18000, 32767]);
});

test('qmc5883p: single mode measures once, soft reset restores defaults, 29H counted unmodeled', async () => {
  const s = await one('qmc5883p', { x: 0.1 });
  s.advance(250);
  s.write(A, [0x0a, 0x02]);
  s.advance(700);
  assert.deepEqual(s.readReg(A, 0x09, 1), [1]);
  s.advance(5_000);
  assert.deepEqual(s.readReg(A, 0x09, 1), [0], 'no second sample');
  s.write(A, [0x0a, 0xcd]); s.write(A, [0x0b, 0x80]);
  assert.deepEqual(s.readReg(A, 0x0a, 2), [0, 0]);
  s.write(A, [0x29, 0x06]);
  assert.equal(s.state().unmodeled, 1);
});

/* ---------------- AK09911（AKM MS1526-E-01）：0.6 µT/LSB、Hadj = H × (ASA/128 + 1) ---------------- */
const K = 0x0c;
const akCode = (uT, asa) => Math.max(-8190, Math.min(8190, Math.round(uT / 0.6 / (asa / 128 + 1))));

test('ak09911: chips, compiles, WIA1 48H / WIA2 05H at 0x0C/0x0D, auto-increment 03H -> 10H and 18H -> 00H', async () => {
  assert.deepEqual(DESCRIPTORS.ak09911.chips, ['AK09911', 'AK09911C']);
  assert.deepEqual(compileDescriptor(DESCRIPTORS.ak09911).problems, []);
  const s = await one('ak09911', { address: 0x0d });
  assert.equal(s.readReg(0x0c, 0x00, 1), null);
  assert.deepEqual(s.readReg(0x0d, 0x00, 5), [0x48, 0x05, 0, 0, 0], 'after INFO2 the pointer jumps to ST1');
  assert.deepEqual(s.readReg(0x0d, 0x18, 2), [0, 0x48], 'after ST2 back to WIA1');
});

test('ak09911: single measurement 7.2 ms, data after sensitivity adjustment, DRDY cleared by data read, back to power-down', async () => {
  const s = await one('ak09911', { x: 31.5, y: -12, z: -48.3, asax: 128, asay: 160, asaz: 90 });
  s.write(K, [0x31, 0x01]);
  s.advance(7_100);
  assert.deepEqual(s.readReg(K, 0x10, 1), [0]);
  s.advance(100);
  assert.deepEqual(s.readReg(K, 0x31, 1), [0], 'single mode returns to power-down');
  const b = s.readReg(K, 0x10, 9);
  assert.equal(b[0] & 1, 1);
  assert.deepEqual([s16(b[1], b[2]), s16(b[3], b[4]), s16(b[5], b[6])], [akCode(31.5, 128), akCode(-12, 160), akCode(-48.3, 90)]);
  assert.equal(b[8], 0, 'ST2 HOFL 0');
  assert.deepEqual(s.readReg(K, 0x10, 1), [0], 'data read cleared DRDY');
  s.write(K, [0x31, 0x1f]);
  assert.deepEqual(s.readReg(K, 0x60, 3), [128, 160, 90], 'ASA readable in Fuse ROM access mode');
});

test('ak09911: continuous mode 4 (100 Hz), read protection until ST2, DOR on skip, HOFL on |X|+|Y|+|Z| >= 4912 uT, prohibited changes unmodeled', async () => {
  const s = await one('ak09911', { x: 10, y: 0, z: 0, asax: 0 });
  s.write(K, [0x31, 0x08]);
  s.advance(7_200);
  assert.deepEqual(s.readReg(K, 0x10, 1), [1]);
  s.readReg(K, 0x11, 2); // start reading, do not finish (no ST2)
  s.send({ device: 'd', action: 'set', x: 20 });
  s.advance(10_000);
  assert.deepEqual(s.readReg(K, 0x10, 1), [2], 'measurement during reading is skipped: no data ready, DOR set (6.4.3.5)');
  assert.deepEqual(s.readReg(K, 0x11, 2).map((v, i, a) => (i ? null : s16(a[0], a[1])))[0], akCode(10, 0), 'protected data unchanged');
  s.readReg(K, 0x18, 1); // finish reading
  s.advance(10_000);
  assert.deepEqual(s.readReg(K, 0x10, 1), [1]);
  s.advance(10_000);
  assert.deepEqual(s.readReg(K, 0x10, 1), [3], 'previous data not read: DOR');
  s.send({ device: 'd', action: 'set', x: 3000, y: 2000 });
  s.advance(10_000);
  assert.deepEqual(s.readReg(K, 0x18, 1), [0x08], 'HOFL');
  s.write(K, [0x31, 0x02]);
  assert.equal(s.state().unmodeled, 1, 'continuous to continuous without power-down');
  assert.deepEqual(s.readReg(K, 0x31, 1), [0x08]);
  s.write(K, [0x32, 0x01]);
  assert.deepEqual(s.readReg(K, 0x31, 2), [0, 0], 'soft reset: power-down, SRST cleared');
});
