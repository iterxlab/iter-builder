/** TSL2561 against TAOS059N through the public circuit/world path; expected counts from Table 6 and notes 5-7. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { world } from './described-harness.mjs';

const one = (extra = {}) => world([{ id: 'd', type: 'tsl2561', pins: { sda: 'SDA', scl: 'SCL' }, ...extra }]);
const A = 0x39;
const word = (s, cmd) => { const b = s.readReg(A, cmd, 2); return b[0] | (b[1] << 8); };

test('tsl2561: catalog chips by part, ID PARTNO, power up with 03h reads back 03h, first conversion after 402 ms', async () => {
  const d = describeDevices().find((x) => x.type === 'tsl2561');
  assert.ok(d.chips.includes('TSL2561') && d.chipsBy.values.TSL2560.includes('TSL2560CS'));
  const s = await one({ ch0: 1000, ch1: 250 });
  assert.deepEqual(s.readReg(A, 0x8a, 1), [0x10], 'PARTNO 0001 = TSL2561');
  s.write(A, [0x80, 0x03]);
  assert.deepEqual(s.readReg(A, 0x80, 1), [0x03]);
  assert.deepEqual(s.readReg(A, 0x81, 1), [0x02], 'TIMING defaults to 02h (402 ms, low gain)');
  s.advance(401_000);
  assert.equal(word(s, 0xac), 0, 'no data before the first integration ends');
  s.advance(1_000);
  assert.equal(word(s, 0xac), 1000); assert.equal(word(s, 0xae), 250);
});

test('tsl2561: integration scale 11/322 and 81/322, 16x gain, full-scale clamp, TIMING takes effect at the next integration', async () => {
  const s = await one({ ch0: 3000, ch1: 100 });
  s.write(A, [0x81, 0x10]); // 13.7 ms, 16x
  s.write(A, [0x80, 0x03]);
  s.advance(13_700);
  assert.equal(word(s, 0xac), Math.min(5047, Math.floor(3000 * 16 * 11 / 322)), 'clamped at 5047');
  assert.equal(word(s, 0xae), Math.floor(100 * 16 * 11 / 322));
  s.write(A, [0x81, 0x01]); // 101 ms, 1x
  s.advance(13_700 + 101_000);
  assert.equal(word(s, 0xac), Math.floor(3000 * 81 / 322));
});

test('tsl2561: a data byte without CMD goes to the stored register, low byte latches the high byte, unmodeled accesses counted', async () => {
  const s = await one({ ch0: 300, ch1: 0 });
  s.write(A, [0x0a]); // Send Byte with MSB = 0: data 0x0A to CONTROL (command register 00h at power on)
  assert.deepEqual(s.read(A, 1), [0x0a], 'Receive Byte returns the stored register (CONTROL)');
  s.write(A, [0x80, 0x03]);
  s.advance(402_000);
  assert.deepEqual(s.readReg(A, 0x8c, 1), [300 & 0xff]);
  s.send({ device: 'd', action: 'set', ch0: 65535 });
  s.advance(402_000);
  assert.deepEqual(s.readReg(A, 0x8d, 1), [300 >> 8], 'high byte reads the shadow latched by the previous low-byte read');
  s.write(A, [0x86, 0x10]);
  s.write(A, [0x87, 0x00]);
  s.write(A, [0x81, 0x02, 0x00]);
  assert.equal(s.state().unmodeled, 3, 'INTR level mode, reserved 7h, second byte without WORD');
});
