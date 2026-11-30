/**
 * [INPUT]: Public simulate API, HLK-LD2450 1.1.0 and the e9_ld2450 sketch.
 * [OUTPUT]: ESP32-C3 evidence for the ld2450 model at 256000 baud: the library finds the 30-byte AA FF 03 00 … 55 CC report, reads the 320 mm
 *           resolution and marks the empty slot invalid. It casts X/Y/speed as two's complement, while the protocol (V1.03 Table 10 and its example)
 *           encodes them sign-magnitude with the top bit meaning positive: for the manual's example target the library reads 782 / −31055 / 16,
 *           the protocol values are −782 / 1713 / −16. The test pins both, so a host knows that library misreads the sign.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. UNO is not covered: SoftwareSerial cannot receive 256000 baud.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e9_ld2450/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('ESP32-C3: the HLK-LD2450 library reads the ld2450 report frame (and misreads the sign-magnitude coordinates)', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch, fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', lockedLibraries: ['HLK-LD2450@1.1.0'], duration: '5s', until: 'LD2450 done',
    circuit: { devices: [{ id: 'radar', type: 'ld2450', pins: { tx: 'GPIO6', rx: 'GPIO7' }, t1: true, t1x: -782, t1y: 1713, t1speed: -16 }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /lib 782 -31055 16 320 1\r?\n/);
  assert.match(result.serial, /protocol -782 1713 -16\r?\n/);
  assert.match(result.serial, /second 0\r?\n/);
  const s = result.devices.radar.state;
  assert.deepEqual([s.targets, s.unmodeled, s.badFrames], [1, 0, 0]);
  assert.equal(result.devices.radar.level, 'device');
});
