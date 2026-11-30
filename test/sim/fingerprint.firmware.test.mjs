/**
 * [INPUT]: Public simulate API, Adafruit Fingerprint Sensor Library 2.1.4 and the e8_fingerprint sketch.
 * [OUTPUT]: UNO evidence for the fingerprint model (AS608 defaults, 57600 baud over SoftwareSerial): verifyPassword, getParameters (capacity 300,
 *           57600), template count, no finger, a known finger found at its page with the score, a stranger not found (09), enrolling the stranger at
 *           id 9 and finding it, and the fingerprint event carrying the published outputs.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e8_fingerprint/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('UNO: Adafruit_Fingerprint verifies, searches a known finger, misses a stranger and enrolls it', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {}; const events = [];
  const script = [
    { match: /place\r?\n/, send: { finger: 'alice' } },
    { match: /swap\r?\n/, send: { finger: 'bob' } },
  ];
  let output = ''; let next = 0;
  const result = await simulate(ctx, {
    sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['Adafruit Fingerprint Sensor Library@2.1.4'],
    duration: '20s', until: 'FP done', control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) control.send({ device: 'fp', action: 'set', ...script[next++].send });
    },
    onDeviceEvent: (e) => events.push(e),
    circuit: { devices: [{ id: 'fp', type: 'fingerprint', pins: { tx: 'D3', rx: 'D2' }, templates: '5=alice' }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /password 1\r?\nparams 0 300 57600\r?\ntemplates 1\r?\nempty window 2\r?\n/);
  assert.match(result.serial, /known image 0\r?\nknown tz 0\r?\nknown search 0 5 100\r?\n/);
  assert.match(result.serial, /stranger image 0\r?\nstranger tz 0\r?\nstranger search 9\r?\n/);
  assert.match(result.serial, /enroll 000000\r?\nenrolled image 0\r?\nenrolled tz 0\r?\nenrolled search 0 9 100\r?\ntemplates 2\r?\n/);
  const s = result.devices.fp.state;
  assert.deepEqual(s.enrolled, { 5: 'alice', 9: 'bob' });
  assert.deepEqual([s.badPackets, s.unmodeled], [0, 0]);
  const published = events.filter((e) => e.kind === 'fingerprint').map((e) => e.data);
  assert.deepEqual(published.at(-1), { templateCount: 2, lastSearch: { code: 0, page: 9, score: 100 }, enrolled: { 5: 'alice', 9: 'bob' } });
});
