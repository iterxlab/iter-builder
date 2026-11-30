/**
 * [INPUT]: Public simulate API, SparkFun WM8960 Arduino Library 1.0.6 and the e9_wm8960 sketch (ESP_I2S on ESP32-C3).
 * [OUTPUT]: UNO / ESP32-C3 evidence for the wm8960 device: the library's write-only control words configure power, routing, volumes,
 *           interface format and the PLL; on ESP32-C3 the firmware's I2S stream reaches DACDAT and is counted on the powered DAC paths.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Expected values come from WM8960 Rev 4.2 (register descriptions, Table 45), not
 *        from the model. setDacLeftDigitalVolumeDB(0) writes code 195 because the library uses the ADC scale (offset 97.5) for the DAC;
 *        the datasheet DAC scale (0xFF = 0 dB, 0.5 dB steps) makes that -30 dB, which is what the chip would do.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e9_wm8960/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, pins] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', { sda: 'A4', scl: 'A5' }],
  ['ESP32-C3', 'esp32:esp32:esp32c3', '3.3.12', { sda: 'GPIO8', scl: 'GPIO9', bclk: 'GPIO4', ws: 'GPIO5', din: 'GPIO6' }],
]) {
  test(`${board}: SparkFun WM8960 configures the codec${pins.din ? ' and ESP_I2S audio reaches DACDAT' : ''}`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['SparkFun WM8960 Arduino Library@1.0.6'], duration: '5s', until: 'WM8960 done',
      circuit: { devices: [{ id: 'codec', type: 'wm8960', pins, mclkHz: 24e6 }] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    assert.match(result.serial, /begin=1\r?\n/);
    const s = result.devices.codec.state;
    assert.equal(s.unmodeled, 0);
    assert.equal(s.readAttempts, 0, 'the library keeps a local register copy and never reads');
    assert.equal(s.power.vref, true); assert.equal(s.power.vmid, '2x50k');
    assert.deepEqual([s.power.dacL, s.power.dacR, s.power.lout1, s.power.rout1, s.power.spkL, s.power.spkR, s.power.out3, s.power.pll, s.power.lomix, s.power.romix],
      [true, true, true, true, true, true, true, true, true, true]);
    assert.equal(s.routing.leftOutputMixer.dac, true); assert.equal(s.routing.rightOutputMixer.dac, true);
    assert.equal(s.routing.speakers, 'both');
    assert.deepEqual(s.volume.headphone, { left: -6, right: -6 });
    assert.deepEqual(s.volume.speaker, { left: 0, right: 0 });
    assert.deepEqual(s.volume.dac, { left: -30, right: -30 });
    assert.equal(s.volume.dacSoftMute, false);
    assert.deepEqual([s.interface.format, s.interface.wordLength, s.interface.master], ['i2s', 16, false]);
    // Table 45: 24 MHz, prescale /2, R = 7.5264 → f2 90.3168 MHz → /4 /2 = 11.2896 MHz → /256 = 44.1 kHz.
    assert.ok(Math.abs(s.clocking.sysclkHz - 11.2896e6) < 1, String(s.clocking.sysclkHz));
    assert.ok(Math.abs(s.clocking.dacRateHz - 44100) < 0.01, String(s.clocking.dacRateHz));
    if (pins.din) {
      assert.match(result.serial, /i2s sent/);
      assert.equal(s.audio.rateHz, 44100);
      assert.equal(s.audio.received, 128);
      assert.deepEqual([s.audio.left, s.audio.right, s.audio.signal], [{ samples: 64, peak: 8000 }, { samples: 64, peak: 1200 }, true]);
    }
    assert.equal(result.devices.codec.level, 'device');
  });
}
