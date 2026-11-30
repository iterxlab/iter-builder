/**
 * [INPUT]: Public simulate API and the esp_ledc_lowside Arduino sketch (Arduino-ESP32 core LEDC, no external libraries).
 * [OUTPUT]: ESP32-C3 evidence for GPIO -> N-MOS low-side switch -> brushed motor with its other end on the supply (dc-motor tied):
 *           gates held off by their pull-downs before LEDC attaches, 20 kHz 39.84 % PWM measured on the switch, the motor with a freewheel
 *           diode settling at duty × no-load speed, the one without a diode at the coast-weighted speed, and both stopping when the duty goes to 0.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in to real board builds and controlled simulation (esp-emu WASM).
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/esp_ledc_lowside/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('ESP32-C3: ledcWrite on an N-MOS low-side switch drives a supply-tied dc-motor', { skip: !enabled }, async (t) => {
  const ctx = await createContext({ quiet: true });
  const duty = 102 / 256;
  /* dc-motor 缺省 tauMs 80、coastTauMs 240、空载 200 rpm：无二极管时稳态 = ω0·(D/τd)/(D/τd + (1−D)/τc) */
  const coastWeighted = 200 * (duty / 80) / (duty / 80 + (1 - duty) / 240);
  const devices = [
    { id: 'Q1', type: 'low-side-switch', gatePull: 'down', freewheel: 'diode', pins: { gate: 'GPIO4', drain: 'net:Q1D' } },
    { id: 'M1', type: 'dc-motor', tied: { m1: 1 }, pins: { m2: 'net:Q1D' } },
    { id: 'Q2', type: 'low-side-switch', gatePull: 'down', freewheel: 'none', pins: { gate: 'GPIO5', drain: 'net:Q2D' } },
    { id: 'M2', type: 'dc-motor', tied: { m1: 1 }, pins: { m2: 'net:Q2D' } },
  ];
  /* 20 kHz PWM 期间 drive 是采样那一刻的瞬时态（导通段 forward、关断段 brake/coast），所以 PWM 段只判占空比与转速 */
  const expect = [
    { device: 'Q1', path: 'conducting', at: '250ms', equals: false },
    { device: 'Q2', path: 'conducting', at: '250ms', equals: false },
    { device: 'M1', path: 'rpm', at: '250ms', equals: 0 },
    { device: 'M2', path: 'rpm', at: '250ms', equals: 0 },
    { device: 'Q1', path: 'dutyPct', at: '1250ms', near: [duty * 100, 0.5] },
    { device: 'Q1', path: 'frequencyHz', at: '1250ms', near: [20000, 20] },
    { device: 'Q2', path: 'dutyPct', at: '1250ms', near: [duty * 100, 0.5] },
    { device: 'M1', path: 'dutyPct', at: '1250ms', near: [duty * 100, 0.5] },
    { device: 'M1', path: 'rpm', at: '1250ms', near: [200 * duty, 3] },
    { device: 'M2', path: 'rpm', at: '1250ms', near: [coastWeighted, 4] },
    { device: 'Q1', path: 'conducting', at: '2250ms', equals: false },
    { device: 'M1', path: 'drive', at: '2250ms', equals: 'brake' },
    { device: 'M2', path: 'drive', at: '2250ms', equals: 'coast' },
    { device: 'M1', path: 'rpm', at: '2250ms', near: [0, 1] },
    { device: 'M2', path: 'rpm', at: '2250ms', near: [0, 5] },
  ];
  const result = await simulate(ctx, { sketch, fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', duration: '2300ms', circuit: { devices, expect } });
  assert.equal(result.clock.controlled, true);
  const failed = result.checks.filter(({ ok, level }) => ok !== true || level !== 'device');
  assert.deepEqual(failed, [], JSON.stringify(failed));
  assert.equal(result.checks.length, expect.length);
  t.diagnostic(result.checks.map(({ device, path, at, actual }) => `${device}.${path}@${at}=${actual}`).join('; '));
});
