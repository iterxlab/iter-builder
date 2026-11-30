/**
 * [INPUT]: Public simulate API and hbridge_variants Arduino sketch, no external libraries.
 * [OUTPUT]: UNO / ESP32-C3 evidence for TA6586, L293D and both specified L9110S variants:
 *           actual virtual output nets (including high impedance), PWM and connected dc-motor state.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in to real board builds and controlled simulation.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/hbridge_variants/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, inputA, inputB, tiInputA, tiEnable, hz] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', 'D5', 'D7', 'D8', 'D6', 16_000_000 / (64 * 256)],
  ['ESP32-C3', 'esp32:esp32:esp32c3', '3.3.12', 'GPIO4', 'GPIO5', 'GPIO6', 'GPIO7', 1000],
]) {
  test(`${board}: E5 H-bridge silicon variants drive DC motors on their documented rails`, { skip: !enabled }, async (t) => {
    const ctx = await createContext({ quiet: true });
    const devices = [];
    const stimuli = [];
    const expect = [];
    const z = [null, null];
    const low = [0, 0];
    const high = [1, 1];
    const forward = [1, 0];
    const reverse = [0, 1];
    for (const [id, chip, inputs, outputPins, lowLow, highHigh, disabled, pwmOff] of [
      ['rz', 'ta6586', { fi: inputA, bi: inputB }, ['fo', 'bo'], z, low, forward, z],
      ['ti', 'l293d', { '1a': tiInputA, '2a': inputB, '12en': tiEnable }, ['1y', '2y'], low, high, z, z],
      ['hg', 'l9110s-hgsemi', { ia: inputA, ib: inputB }, ['oa', 'ob'], z, low, forward, z],
      ['umw', 'l9110s-umw', { ia: inputA, ib: inputB }, ['oa', 'ob'], low, high, forward, low],
    ]) {
      const net = [`net:${id}_1`, `net:${id}_2`];
      const motor = `${id}_motor`;
      devices.push({ id, type: 'h-bridge', chip, pins: { ...inputs, [outputPins[0]]: net[0], [outputPins[1]]: net[1] } },
        { id: motor, type: 'dc-motor', pins: { m1: net[0], m2: net[1] } });
      stimuli.push({ at: '2900ms', device: id, power: false }, { at: '3300ms', device: id, power: true });
      const phase = (at, rails, drive) => {
        expect.push(...net.map((pin, i) => ({ pin, path: 'level', at, equals: rails[i] })),
          { device: motor, path: 'drive', at, equals: drive });
      };
      phase('260ms', id === 'ti' ? z : lowLow, id === 'ti' || lowLow === z ? 'coast' : 'brake');
      phase('660ms', forward, 'forward');
      phase('1060ms', reverse, 'reverse');
      phase('1460ms', highHigh, 'brake');
      phase('1860ms', lowLow, lowLow === z ? 'coast' : 'brake');
      phase('2660ms', disabled, disabled === z ? 'coast' : 'forward');
      phase('3160ms', z, 'coast');
      phase('3660ms', forward, 'forward');

      expect.push({ device: motor, path: 'rpm', at: '660ms', min: 150 },
        { device: motor, path: 'rpm', at: '1060ms', max: -150 },
        { device: motor, path: 'rpm', at: '1460ms', near: [0, 30] },
        { device: id, path: 'a.direction', at: '2260ms', equals: 'forward' },
        { device: id, path: 'a.dutyPct', at: '2260ms', near: [50, 1] },
        { device: id, path: 'a.frequencyHz', at: '2260ms', near: [hz, 3] },
        { device: motor, path: 'dutyPct', at: '2260ms', near: [50, 1] },
        { device: motor, path: 'rpm', at: '2260ms', min: 50, max: 160 },
        { device: motor, path: 'rpm', at: '3660ms', min: 150 });
      const pwmWindow = { from: '2200ms', to: '2220ms', every: 0.1 };
      for (const [i, pin] of net.entries()) {
        if (forward[i] === pwmOff[i]) {
          expect.push({ pin, path: 'level', ...pwmWindow, mode: 'always', equals: forward[i] });
        } else {
          expect.push(...[forward[i], pwmOff[i]].map((equals) => ({ pin, path: 'level', ...pwmWindow, mode: 'ever', equals })));
        }
      }
    }
    const result = await simulate(ctx, { sketch, fqbn, platformVersion, duration: '3700ms',
      circuit: { devices, stimuli, expect } });
    assert.equal(result.clock.controlled, true);
    assert.equal(result.checks.length, expect.length);
    assert.ok(result.checks.every(({ ok, level }) => ok === true && level === 'device'));
    t.diagnostic(`${result.checks.length} device checks; PWM Hz: ${result.checks.filter(({ path }) => path === 'a.frequencyHz').map(({ actual }) => actual).join(', ')}`);
  });
}
