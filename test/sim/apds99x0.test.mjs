/** APDS-9900 / APDS-9930 against AV02-2867EN / AV02-3190EN: command byte, reset values, IDs, state-machine timing, ALS scaling, shadow registers. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { world } from './described-harness.mjs';

const A = 0x39;
const one = (type, extra = {}) => world([{ id: 'd', type, pins: { sda: 'SDA', scl: 'SCL' }, ...extra }]);
const w16 = (s, reg) => { const b = s.readReg(A, 0xa0 | reg, 2); return b[0] | (b[1] << 8); };

test('apds9900/9930: chips by part, IDs 0x29 / 0x20 / 0x39, reset values ATIME/PTIME/WTIME = 0xFF', async () => {
  const d = describeDevices();
  assert.deepEqual(d.find((x) => x.type === 'apds9900').chipsBy.values, { 'APDS-9900': ['APDS-9900', 'APDS9900'], 'APDS-9901': ['APDS-9901', 'APDS9901'] });
  assert.ok(d.find((x) => x.type === 'apds9930').chips.includes('APDS-9930'));
  for (const [type, part, id] of [['apds9900', 'APDS-9900', 0x29], ['apds9900', 'APDS-9901', 0x20], ['apds9930', 'APDS-9930', 0x39]]) {
    const s = await one(type, { part });
    assert.deepEqual(s.readReg(A, 0x80 | 0x12, 1), [id]);
    assert.deepEqual(s.readReg(A, 0xa0 | 0x01, 3), [0xff, 0xff, 0xff]);
  }
});

test('apds9930: Prox Init + Accum + Prox Wait + Prox ADC, then ALS Init + ALS ADC; AGAIN and AGL; PVALID/AVALID; shadow', async () => {
  const s = await one('apds9930', { ch0: 30, ch1: 7, proximity: 345 });
  s.write(A, [0xa0 | 0x01, 0xf6]); // ATIME 10 cycles
  s.write(A, [0x80 | 0x0e, 8]); s.write(A, [0x80 | 0x0f, 0x22]); // 8 pulses, PDIODE ch1, AGAIN 16x
  s.write(A, [0x80 | 0x00, 0x07]); // PON | AEN | PEN
  const prox = 2730 + 8 * 16 + 2730 + 2730;
  s.advance(prox - 1);
  assert.deepEqual(s.readReg(A, 0x80 | 0x13, 1), [0]);
  s.advance(1);
  assert.deepEqual(s.readReg(A, 0x80 | 0x13, 1), [0x02], 'PVALID');
  assert.equal(w16(s, 0x18), 345);
  s.advance(2730 + 10 * 2730);
  assert.deepEqual(s.readReg(A, 0x80 | 0x13, 1), [0x03]);
  assert.equal(w16(s, 0x14), Math.floor(30 * 16 * 10)); assert.equal(w16(s, 0x16), 7 * 16 * 10);
  s.write(A, [0x80 | 0x0f, 0x21]); s.write(A, [0x80 | 0x0d, 0x04]); // 8x with AGL -> 1.28x
  s.advance(prox + 2730 + 10 * 2730);
  assert.equal(w16(s, 0x14), Math.floor(30 * 8 * 0.16 * 10 + 1e-9));
  assert.deepEqual(s.readReg(A, 0x80 | 0x14, 1), [w16(s, 0x14) & 0xff], 'repeated-byte read');
  const hi = s.readReg(A, 0x80 | 0x15, 1)[0];
  assert.equal(hi, w16(s, 0x14) >> 8, 'high byte comes from the shadow latched by the low-byte read');
});

test('apds9900: 2.72 ms steps, no Prox Init/Wait, wait with WLONG, saturation clamp at 1024 x cycles - 1, unmodeled interrupt and command misuse', async () => {
  const s = await one('apds9900', { ch0: 2000, proximity: 1023 });
  s.write(A, [0xa0 | 0x01, 0xff, 0xff, 0xfe]); // ATIME 1 cycle, PTIME 1, WTIME 2
  s.write(A, [0x80 | 0x0f, 0x20]); // PDIODE Ch1
  s.write(A, [0x80 | 0x0d, 0x02]); // WLONG
  s.write(A, [0x80 | 0x00, 0x0f]);
  const total = 0 + 2720 + 2 * 2720 * 12 + 2720;
  s.advance(total);
  assert.equal(w16(s, 0x14), 1023, '1 cycle saturates at 1023');
  assert.equal(w16(s, 0x18), 1023);
  assert.equal(s.readReg(A, 0x80 | 0x13, 1)[0] & 0x40, 0, 'APDS-9900 has no PSAT bit');
  s.write(A, [0x80 | 0x00, 0x1f]);
  s.write(A, [0x05]);
  s.write(A, [0xc0 | 0x0a]);
  assert.equal(s.state().unmodeled, 3, 'AIEN, first byte without CMD, reserved special function');
  s.write(A, [0x80 | 0x0f, 0x10]);
  s.advance(total);
  assert.equal(s.state().unmodeled, 4, 'PDIODE = 01 is reserved');
});
