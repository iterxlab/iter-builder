/**
 * [INPUT]: Public simulate API, PMS Library 1.1.0 and the e9_gas sketch (ZE08 frames written by hand from the manual).
 * [OUTPUT]: UNO evidence for pms3003 (the library accepts the 24-byte, length-20 frame and reads the atmospheric PM2.5/PM10) and
 *           winsen-gas ze08-ch2o (the 1 s active frame with ppb and full scale, Q&A mode by 0x78 41 with no more active frames, and the 0x86 answer in µg/m³ and ppb).
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e9_gas/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('UNO: PMS Library reads a PMS3003 frame; a hand-written ZE08 reader sees the active frame and the Q&A answer', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['PMS Library@1.1.0'], duration: '12s', until: 'gas done',
    circuit: { devices: [
      { id: 'pm', type: 'pms3003', pins: { tx: 'D6', rx: 'D7' }, atm2_5: 42, atm10: 57 },
      { id: 'hcho', type: 'winsen-gas', model: 'ze08-ch2o', pins: { tx: 'D8', rx: 'D9' }, concentration: 32 },
    ] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /pms 42 57\r?\n/);
  assert.match(result.serial, /ze active 32 5000\r?\nze qa 40 32\r?\n/, '32 ppb = 40 µg/m³, the manual Q&A example');
  const h = result.devices.hcho.state;
  assert.deepEqual([h.mode, h.reads, h.badFrames, h.unmodeled, h.ignored], ['qa', 1, 0, 0, 0]);
  assert.equal(result.devices.pm.state.unmodeled, 0);
  for (const id of ['pm', 'hcho']) assert.equal(result.devices[id].level, 'device', id);
});
