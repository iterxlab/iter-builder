/** AMG8833 descriptor against the Panasonic Grid-EYE specification: codes from the datasheet example tables (pages 13-14). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { one } from './described-harness.mjs';

const A = 0x69;

test('amg8833: chips, compiles, 0x68/0x69, 50 ms setup, first frame after one 10 FPS period, then 1 FPS', async () => {
  assert.deepEqual(DESCRIPTORS.amg8833.chips, ['AMG8833']);
  assert.deepEqual(compileDescriptor(DESCRIPTORS.amg8833).problems, []);
  const s = await one('amg8833', { p1: 25, p64: -20, thermistor: 25 });
  s.advance(50_000);
  assert.deepEqual(s.readReg(A, 0x80, 2), [0, 0], 'no frame yet');
  s.advance(100_000);
  assert.deepEqual(s.readReg(A, 0x80, 2), [0x64, 0x00], '+25 C = 0x064 (page 14)');
  assert.deepEqual(s.readReg(A, 0xfe, 2), [0xb0, 0x0f], '-20 C = -80 LSB = 0xFB0 in two-complement (page 14)');
  assert.deepEqual(s.readReg(A, 0x0e, 2), [0x90, 0x01], 'thermistor +25 C = 0x190 (page 13)');
  s.write(A, [0x02, 0x01]);
  s.send({ device: 'd', action: 'set', p1: 0.25 });
  s.advance(100_000);
  assert.deepEqual(s.readReg(A, 0x80, 2), [0x01, 0x00], 'the frame already scheduled still completes');
  s.send({ device: 'd', action: 'set', p1: -0.25 });
  s.advance(900_000);
  assert.deepEqual(s.readReg(A, 0x80, 2), [0x01, 0x00], '1 FPS: no new frame yet');
  s.advance(100_000);
  assert.deepEqual(s.readReg(A, 0x80, 2), [0xff, 0x0f], '-0.25 C = 0xFFF');
});

test('amg8833: thermistor sign + magnitude, a 128-byte burst returns all 64 pixels, initial reset, interrupt and sleep counted unmodeled', async () => {
  const pixels = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`p${i + 1}`, 20 + i * 0.25]));
  const s = await one('amg8833', { ...pixels, thermistor: -20 });
  s.advance(150_000);
  assert.deepEqual(s.readReg(A, 0x0e, 2), [0x40, 0x09], '-20 C = 0x940');
  const b = s.readReg(A, 0x80, 128);
  for (let i = 0; i < 64; i++) assert.equal(b[2 * i] | (b[2 * i + 1] << 8), 80 + i, `pixel ${i + 1}`);
  s.write(A, [0x02, 0x01]); s.write(A, [0x01, 0x3f]);
  assert.deepEqual(s.readReg(A, 0x02, 1), [0], 'initial reset restores FPSC');
  s.write(A, [0x03, 0x01]);
  s.write(A, [0x00, 0x10]);
  assert.equal(s.state().unmodeled, 2);
});
