/** ICM-20689 chip-table entry against DS-000114 Rev 2.2: WHO_AM_I, reset values, temperature scale, low-power cycle not modeled. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { world } from './described-harness.mjs';

const A = 0x68;
const s16 = (h, l) => { const v = (h << 8) | l; return v & 0x8000 ? v - 65536 : v; };

test('icm20689: chips, WHO_AM_I 0x98, PWR_MGMT_1 resets to 0x40 (sleep), temperature 326.8 LSB/C at 25 C, accel/gyro scales', async () => {
  assert.deepEqual(describeDevices().find((d) => d.type === 'icm20689').chips, ['ICM-20689', 'ICM20689']);
  const s = await world([{ id: 'd', type: 'icm20689', pins: { sda: 'SDA', scl: 'SCL' }, ax: 0.5, gz: -10, temperature: 31 }]);
  assert.deepEqual(s.readReg(A, 0x75, 1), [0x98]);
  assert.deepEqual(s.readReg(A, 0x6b, 1), [0x40]);
  s.write(A, [0x6b, 0x01]);
  s.advance(2_000);
  const b = s.readReg(A, 0x3b, 14);
  assert.equal(s16(b[0], b[1]), 8192, '16384 LSB/g at +-2 g');
  assert.equal(s16(b[6], b[7]), Math.round(6 * 326.8));
  assert.equal(s16(b[12], b[13]), -1310, '131 LSB/(deg/s) at +-250 dps');
  assert.equal(s.state().unmodeled, 0);
});

test('icm20689: ACCEL_CYCLE or GYRO_CYCLE stops sampling and is counted unmodeled once per entry', async () => {
  const s = await world([{ id: 'd', type: 'icm20689', pins: { sda: 'SDA', scl: 'SCL' } }]);
  s.write(A, [0x6b, 0x21]);
  assert.equal(s.state().mode, 'low-power');
  assert.equal(s.state().unmodeled, 1);
  s.write(A, [0x6b, 0x01]); s.write(A, [0x1e, 0x80]);
  assert.equal(s.state().unmodeled, 2);
});
