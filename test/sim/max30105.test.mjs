/** MAX30105 against Maxim 19-8531 Rev 1: green LED3 PA at 0x0E, Table 9 slot codes, PILOT_PA, proximity not modeled; MAX30102 unchanged. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { world } from './described-harness.mjs';

const A = 0x57;
const dev = (type, extra = {}) => world([{ id: 'd', type, pins: { sda: 'SDA', scl: 'SCL' }, ...extra }]);

test('max30105: chips, PART_ID 0x15, LED3 at 0x0E and PILOT_PA at 0x10, slot codes 3 = green and 5..7 = pilot-driven LEDs', async () => {
  assert.deepEqual(describeDevices().find((d) => d.type === 'max30105').chips, ['MAX30105', 'MAX30105EFD+', 'MAX30105EFD+T']);
  const s = await dev('max30105');
  assert.deepEqual(s.readReg(A, 0xff, 1), [0x15]);
  s.write(A, [0x0c, 0x10, 0x20, 0x30, 0x00, 0x40]);
  assert.deepEqual(s.readReg(A, 0x0e, 1), [0x30]);
  assert.deepEqual(s.readReg(A, 0x10, 1), [0x40]);
  s.write(A, [0x11, 0x21, 0x53]); s.write(A, [0x09, 0x07]);
  assert.deepEqual(s.state().channels, ['red', 'ir', 'green', 'red-pilot']);
  assert.deepEqual(s.state().ledCurrentMa, { red: 3.2, ir: 6.4, green: 9.6 });
  s.write(A, [0x12, 0x47]);
  assert.deepEqual(s.state().channels, ['red', 'ir', 'green-pilot', 'none']);
});

test('max30105: PROX_INT_EN is counted unmodeled and sampling starts immediately; max30102 keeps 3..7 as no-LED slots and no LED3', async () => {
  const s = await dev('max30105');
  s.write(A, [0x02, 0x10]);
  assert.equal(s.state().unmodeled, 1);
  s.write(A, [0x0a, 0x27]); s.write(A, [0x0c, 0x1f, 0x1f]); s.write(A, [0x09, 0x03]);
  s.advance(10_000);
  assert.equal(s.state().produced, 1, 'first sample one period after entering the mode');
  const t = await dev('max30102');
  t.write(A, [0x11, 0x33]); t.write(A, [0x09, 0x07]);
  assert.deepEqual(t.state().channels, ['none', 'none']);
  t.write(A, [0x0e, 0x55]);
  assert.deepEqual(t.readReg(A, 0x0e, 1), [0], 'MAX30102 has no LED3 register');
});
