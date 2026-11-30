/**
 * [INPUT]: Public simulate API, Easy Nextion Library 1.0.6 and the e10_easynextion sketch.
 * [OUTPUT]: UNO evidence for serial-hmi on the hardware Serial at 9600: the library's writeStr / writeNum land in the screen's attributes,
 *           readNumber gets the project value through get n0.val (0x71), and two scene touches on b0 run its release code
 *           "printh 23 02 54 01", which NextionListen() turns into trigger1(): the LED toggles and t0.txt follows. Nothing is unmodeled.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';

test('UNO: EasyNextion writes, reads back and reacts to touches on a TJC screen', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/e10_easynextion/', import.meta.url)), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['Easy Nextion Library@1.0.6'],
    duration: '3s',
    circuit: {
      devices: [
        { id: 'hmi', type: 'serial-hmi', model: 'tjc', pins: { tx: 'D1', rx: 'D0' }, pages: [{ name: 'home', components: [
          { name: 't0', attrs: { txt: '' } }, { name: 'n0', attrs: { val: 41 } }, { name: 'b0', attrs: { txt: 'LED' }, release: ['printh 23 02 54 01'] }] }] },
        { id: 'led', type: 'led', pins: { pin: 'D13' } },
      ],
      stimuli: [{ at: 1000, device: 'hmi', action: 'touch', component: 'b0' }, { at: 2000, device: 'hmi', action: 'touch', component: 'b0' }],
      expect: [
        { device: 'hmi', path: 'attributes.t0.txt', at: 900, equals: 'Ready' },
        { device: 'led', path: 'on', at: 1500, equals: true }, { device: 'hmi', path: 'attributes.t0.txt', at: 1500, equals: 'ON' },
        { device: 'led', path: 'on', equals: false }, { device: 'hmi', path: 'attributes.t0.txt', equals: 'OFF' },
        { device: 'hmi', path: 'attributes.n0.val', equals: 42 },
      ],
    },
  });
  for (const c of result.checks) assert.equal(c.ok, true, JSON.stringify(c));
  const s = result.devices.hmi.state;
  assert.equal(s.unmodeled, 0);
  assert.deepEqual(s.log, ['t0.txt="Ready"', 'get n0.val', 'n0.val=42', 't0.txt="ON"', 't0.txt="OFF"']);
});
