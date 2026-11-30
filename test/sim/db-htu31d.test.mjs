/** HTU31D descriptor against TE HTU31D REV3 (01/2021): expected codes from the datasheet formulas and CRC properties, not from the model. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { one } from './described-harness.mjs';

/* Table 14: poly x^8+x^5+x^4+1, init 0x00, no final XOR */
const crc = (bytes) => { let c = 0; for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x31) & 0xff : (c << 1) & 0xff; } return c; };
const tCode = (t) => Math.round((t + 40) / 165 * 65535);
const rhCode = (h) => Math.round(h / 100 * 65535);

test('htu31d: chips, compiles, address 0x40/0x41, power-up within 1 ms', async () => {
  assert.deepEqual(DESCRIPTORS.htu31d.chips, ['HTU31D']);
  assert.deepEqual(compileDescriptor(DESCRIPTORS.htu31d).problems, []);
  assert.deepEqual(DESCRIPTORS.htu31d.address.allowed, [0x40, 0x41]);
  const s = await one('htu31d', { address: 0x41 });
  s.advance(1000);
  assert.equal(s.write(0x40, [0x40]), false, 'only the strapped address answers');
  assert.equal(s.write(0x41, [0x0a]), true);
});

test('htu31d: conversion then Read T&RH, OSR timing of Table 5, CRC over each word, Read RH, serial number', async () => {
  const s = await one('htu31d', { temperature: 21.3, humidity: 47.9, serial: 0x31d0ab });
  s.advance(1000);
  s.write(0x40, [0x0a]);
  const serial = s.read(0x40, 4);
  assert.deepEqual(serial, [0x31, 0xd0, 0xab, crc([0x31, 0xd0, 0xab])]);
  s.write(0x40, [0x5e]); // OSR RH 3, T 3
  s.advance(19_800);
  assert.equal(s.state().converting, true, '12.1 + 7.8 ms not elapsed');
  s.advance(200);
  assert.equal(s.state().converting, false);
  s.write(0x40, [0x00]);
  const b = s.read(0x40, 6);
  const t = (b[0] << 8) | b[1]; const h = (b[3] << 8) | b[4];
  assert.equal(t, tCode(21.3)); assert.equal(h, rhCode(47.9));
  assert.equal(b[2], crc(b.slice(0, 2))); assert.equal(b[5], crc(b.slice(3, 5)));
  s.send({ device: 'd', action: 'set', temperature: -20, humidity: 90 });
  s.write(0x40, [0x10]);
  assert.deepEqual(s.read(0x40, 3).slice(0, 2), [h >> 8, h & 0xff], 'only Conversion updates the values');
  s.write(0x41 - 1, [0x41]); // X bit set, OSR 0/0
  s.advance(2_600);
  s.write(0x40, [0x01]);
  const c = s.read(0x40, 6);
  assert.equal((c[0] << 8) | c[1], tCode(-20)); assert.equal((c[3] << 8) | c[4], rhCode(90));
});

test('htu31d: heater on/off, reset to defaults with a 15 ms bound, Read Diagnostic counted unmodeled', async () => {
  const s = await one('htu31d');
  s.advance(1000);
  s.write(0x40, [0x04]); assert.equal(s.state().heater, true);
  s.write(0x40, [0x02]); assert.equal(s.state().heater, false);
  s.write(0x40, [0x04]); s.write(0x40, [0x1e]); s.advance(15_000);
  assert.equal(s.state().heater, false, 'reset restores the default settings');
  s.write(0x40, [0x08]);
  assert.equal(s.state().unmodeled, 1);
});
