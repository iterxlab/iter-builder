/**
 * [INPUT]: Public simulate API, Adafruit MAX31855 library 1.4.2 (with Adafruit BusIO 1.17.4) and the e7_max31855 sketch.
 * [OUTPUT]: UNO / ESP32-C3 evidence for the max31855 device without a MOSI wire, over hardware SPI (mode 0) and, on UNO, the
 *           library's software SPI: signed thermocouple and internal temperatures, the OC / SCG / SCV fault bits turning
 *           readCelsius() into NAN, and a powered-off chip leaving SO undriven.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Expected values come from MAX31855 19-5793 Rev 5 (Tables 2–5:
 *        0.25 °C and 0.0625 °C steps, D16 fault, D2 SCV, D1 SCG, D0 OC), not from the model.
 *        Software SPI runs on UNO only: Adafruit BusIO defines BUSIO_USE_FAST_PINIO on ESP32, so its software SPI reads and writes
 *        the GPIO registers directly and bypasses the Arduino GPIO HAL the ESP firmware shim reports pins through (the same class
 *        of limit as Arduino_GFX Arduino_HWSPI in link-audit); a chip on those pins never sees the clock and reads the idle 0xFFFFFFFF.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e7_max31855/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, hwPins, swPins] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', { sck: 'D13', cs: 'D10', miso: 'D12' }, { sck: 'D5', cs: 'D4', miso: 'D3' }],
  ['ESP32-C3', 'esp32:esp32:esp32c3', '3.3.12', { sck: 'GPIO4', cs: 'GPIO7', miso: 'GPIO5' }, null],
]) {
  test(`${board}: Adafruit MAX31855 reads temperatures and faults without MOSI`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {};
    const script = [
      { match: /ready1\r?\n/, send: [{ device: 'hw', action: 'set', temperature: -12.6, coldJunction: -3.0625 }, { device: 'sw', action: 'set', temperature: 1000.1 }] },
      { match: /ready2\r?\n/, send: [{ device: 'hw', action: 'set', open: true }, { device: 'sw', action: 'set', shortGnd: true }] },
      { match: /ready3\r?\n/, send: [{ device: 'hw', action: 'set', open: false, shortVcc: true }, { device: 'sw', action: 'set', shortGnd: false }] },
      { match: /ready4\r?\n/, send: [{ device: 'hw', power: false }] },
    ].map((step) => ({ ...step, send: step.send.filter((s) => swPins || s.device !== 'sw') }));
    let output = ''; let next = 0;
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['Adafruit MAX31855 library@1.4.2', 'Adafruit BusIO@1.17.4'], duration: '10s', until: 'MAX31855 done', control,
      onSerial(chunk) {
        output += chunk;
        while (script[next]?.match.test(output)) for (const s of script[next++].send) control.send(s);
      },
      circuit: { devices: [
        { id: 'hw', type: 'max31855', pins: hwPins, temperature: 23.5, coldJunction: 21.25 },
        ...(swPins ? [{ id: 'sw', type: 'max31855', pins: swPins, temperature: 400.25, coldJunction: 24.0625 }] : []),
      ] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    const sw = (re, message) => { if (swPins) assert.match(result.serial, re, message); };
    assert.match(result.serial, /a hw 23\.50 21\.2500 err 0\r?\n/);
    sw(/a sw 400\.25 24\.0625 err 0\r?\n/);
    // -12.6 / 0.25 = -50.4 → -50 = -12.50 °C; 1000.1 / 0.25 = 4000.4 → 4000 = 1000.00 °C.
    assert.match(result.serial, /b hw -12\.50 -3\.0625 err 0\r?\n/);
    sw(/b sw 1000\.00 24\.0625 err 0\r?\n/);
    assert.match(result.serial, /c hw nan -3\.0625 err 1\r?\n/, 'OC (D0)');
    sw(/c sw nan 24\.0625 err 2\r?\n/, 'SCG (D1)');
    assert.match(result.serial, /d hw nan -3\.0625 err 4\r?\n/, 'SCV (D2)');
    sw(/d sw 1000\.00 24\.0625 err 0\r?\n/, 'fault cleared at the next conversion');
    // Powered off: SO undriven. Hardware SPI reads the idle 0xFF bytes (all fault bits set); the bit-banged chip is unaffected.
    assert.match(result.serial, /e hw nan -0\.0625 err 7\r?\n/);
    sw(/e sw 1000\.00 24\.0625 err 0\r?\n/);
    for (const id of swPins ? ['hw', 'sw'] : ['hw']) assert.equal(result.devices[id].level, 'device');
  });
}
