/**
 * [INPUT]: Public simulate API; sketches b2_amp_ctrl (plain digitalWrite / one PORTD write on UNO) and b2_max98357 (ESP_I2S of arduino-esp32 3.3.12 on ESP32-C3).
 * [OUTPUT]: Real-firmware evidence for audio-amp (PAM8403 SHDN/MUTE, TPA2005D1 SHUTDOWN with its 9 ms start-up, LM4871 high-active SHUTDOWN)
 *           and for i2s-amp chip max98357a (SD_MODE shutdown versus left-channel playback over the ESP I2S hub, tON 7 ms).
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Expected values come from the datasheets cited in src/sim/devices/audio/amp.mjs and i2s.mjs.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = (name) => fileURLToPath(new URL(`./sketches/${name}/`, import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('UNO: amplifier control pins - PAM8403 mute/shutdown, TPA2005D1 9 ms start-up, LM4871 high-active shutdown', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: sketch('b2_amp_ctrl'), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', duration: '1s', until: 'amp done',
    circuit: { devices: [
      { id: 'pam', type: 'audio-amp', chip: 'pam8403', pins: { sd: 'D4', mute: 'D5' } },
      { id: 'tpa', type: 'audio-amp', chip: 'tpa2005d1', pins: { sd: 'D6' } },
      { id: 'lm', type: 'audio-amp', chip: 'lm4871', pins: { sd: 'D7' } },
    ] },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  const { pam, tpa, lm } = Object.fromEntries(Object.entries(r.devices).map(([id, d]) => [id, d.state]));
  assert.deepEqual([pam.on, pam.shutdown, pam.muted, tpa.on, lm.on, lm.shutdown], [true, false, false, true, true, false]);
  // The one PORTD write enables all three at the same instant; TPA2005D1 plays 9 ms later, the others at once.
  assert.equal(pam.lastOnAtMs, lm.lastOnAtMs);
  assert.ok(Math.abs(tpa.lastOnAtMs - pam.lastOnAtMs - 9) < 1e-6, `${tpa.lastOnAtMs} vs ${pam.lastOnAtMs}`);
  // delay(100) plus printing "amp done" before the until match: at least 100 ms, well under the next phase.
  assert.ok(pam.onMs >= 100 && pam.onMs < 110, `${pam.onMs}`);
  for (const s of [pam, tpa, lm]) assert.equal(s.unmodeled, 0);
});

test('ESP32-C3: ESP_I2S to a MAX98357A - shutdown while SD_MODE is low, left words played after tON', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: sketch('b2_max98357'), fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', duration: '3s', until: 'max98357 done',
    circuit: { devices: [{ id: 'amp', type: 'i2s-amp', chip: 'max98357a', pins: { bclk: 'GPIO4', ws: 'GPIO5', din: 'GPIO6', sd: 'GPIO7' } }] },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  const s = r.devices.amp.state;
  assert.deepEqual(
    [s.samples, s.peak, s.played, s.playedPeak, s.rateHz, s.enabled, s.receiving, s.mode, s.unmodeled],
    [64, 3000, 32, 1200, 22050, true, true, 'left', 0],
  );
});
