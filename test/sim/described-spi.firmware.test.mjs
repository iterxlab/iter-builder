/**
 * [INPUT]: Public simulate API, SparkFun ADXL345 Arduino Library 1.0.0 and the e5_adxl345_spi sketch.
 * [OUTPUT]: UNO / ESP32-C3 evidence for the adxl345-spi device (the adxl345 descriptor over 4-wire SPI): the library's
 *           SPI_MODE3 transactions, single-byte reads and writes without MB, the 6-byte MB read of DATAX0..DATAZ1,
 *           DATA_READY / Overrun cleared by that read, a changed acceleration and the offset registers.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Expected values come from the ADXL345 Rev. G data sheet
 *        (full resolution 256 LSB/g, offsets 15.6 mg/LSB, BW_RATE 0x0A = 100 Hz), not from the model.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e5_adxl345_spi/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, pins] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10' }],
  ['ESP32-C3', 'esp32:esp32:esp32c3', '3.3.12', { mosi: 'GPIO6', miso: 'GPIO5', sck: 'GPIO4', cs: 'GPIO7' }],
]) {
  test(`${board}: SparkFun ADXL345 reads the adxl345-spi descriptor device over hardware SPI`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {};
    let output = ''; let sent = false;
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['SparkFun ADXL345 Arduino Library@1.0.0'], duration: '5s', until: 'ADXL done', control,
      onSerial(chunk) {
        output += chunk;
        if (!sent && /ready\r?\n/.test(output)) { sent = true; control.send({ device: 'acc', action: 'set', x: 2, y: -0.5, z: 0.75 }); }
      },
      circuit: { devices: [{ id: 'acc', type: 'adxl345-spi', pins, x: -1.5, y: 0.25, z: 1 }] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    assert.match(result.serial, /range 3 full 1 rate 100\.00\r?\n/);
    // Three 100 Hz samples arrived unread during the 30 ms delay: DATA_READY | Watermark | Overrun.
    assert.match(result.serial, /source 83\r?\n/);
    // ±16 g full resolution: 256 LSB/g.
    assert.match(result.serial, /a -384 64 256\r?\n/);
    assert.match(result.serial, /after 2\r?\n/, 'the 6-byte data read clears DATA_READY and Overrun');
    assert.match(result.serial, /b 512 -128 192\r?\n/);
    assert.match(result.serial, /offset 10 0 251\r?\n/);
    // round((2 + 10 × 0.0156) × 256) = 552, round((0.75 − 5 × 0.0156) × 256) = 172.
    assert.match(result.serial, /c 552 -128 172\r?\n/);
    const s = result.devices.acc.state;
    assert.deepEqual([s.measuring, s.unmodeled, s.format, s.bwRate, s.powerCtl], [true, 0, 0x0b, 0x0a, 0x08]);
    assert.equal(result.devices.acc.level, 'device');
  });
}
