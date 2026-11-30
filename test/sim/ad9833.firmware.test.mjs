/**
 * [INPUT]: Public simulate API, AD9833 0.4.5 (Rob Tillaart) and MD_AD9833 1.3.0 (MajicDesigns), sketch b2_ad9833 on UNO hardware SPI.
 * [OUTPUT]: Real-firmware evidence for the ad9833 device: each library's control word, 28-bit frequency word (B28 pairs), phase word and
 *           waveform selection decoded into waveform / status / outputHz / phaseDeg with a 25 MHz MCLK, both in SPI mode 2.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Expected values: f = fMCLK / 2^28 x FREQREG, phase = 360 / 4096 x PHASEREG (AD9833 Rev. G),
 *        with the register words the libraries compute (their formulas are quoted next to each assertion).
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/b2_ad9833/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const MCLK = 25e6;

test('UNO: AD9833 and MD_AD9833 program the DDS over SPI mode 2', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['AD9833@0.4.5', 'MD_AD9833@1.3.0'], duration: '2s', until: 'ad9833 done',
    circuit: { devices: [
      { id: 'rob', type: 'ad9833', pins: { mosi: 'D11', sck: 'D13', cs: 'D10' }, mclkHz: MCLK },
      { id: 'md', type: 'ad9833', pins: { mosi: 'D11', sck: 'D13', cs: 'D9' }, mclkHz: MCLK },
    ] },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  const rob = r.devices.rob.state; const md = r.devices.md.state;
  // Rob: round(1000 * 2^28 / 25e6) = round(10737.418) = 10737; phase round(45 * 4095 / 360) = 512 → 45°; SQUARE1 = OPBITEN | DIV2 → DAC MSB.
  assert.equal(rob.freq[0], 10737);
  assert.deepEqual([rob.waveform, rob.status, rob.phaseDeg, rob.b28, rob.unmodeled], ['square', 'running', 45, true, 0]);
  assert.equal(rob.outputHz, (MCLK * 10737) / 2 ** 28);
  // MD: (uint32_t)(440 * 2^28 / 25e6 + 0.5) = 4724; phase (uint16_t)(512 * 90 / 45 + 0.5) = 1024 → 90°; begin() loads 1000 Hz (10737) into both.
  assert.deepEqual(md.freq, [10737, 4724]);
  assert.deepEqual([md.waveform, md.status, md.fselect, md.pselect, md.phaseDeg, md.unmodeled], ['triangle', 'running', true, true, 90, 0]);
  assert.equal(md.outputHz, (MCLK * 4724) / 2 ** 28);
});
