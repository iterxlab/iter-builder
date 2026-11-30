/**
 * [INPUT]: Public simulate API, Adafruit "MAX6675 library" 1.1.2 and the e7_max6675 sketch.
 * [OUTPUT]: UNO evidence for the max6675 device over bit-banged SPI without a MOSI wire: the injected
 *           temperature at 0.25 °C resolution, D2 (open thermocouple) turning readCelsius() into NAN, and a powered-off chip
 *           leaving SO undriven (the floating MISO reads 0, so the library reports 0.00 °C, not an error).
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. The ESP32-C3 half is not run: the model is proven on UNO; the C3 shim's bit-banged GPIO read
 *        keeps its representative in e3-peripherals.firmware.test.mjs (HX711). Expected values come from MAX6675 19-2235 Rev 3 (Serial Interface,
 *        Figure 2: D14..D3 at 0.25 °C/LSB, D2 open thermocouple), not from the model.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e7_max6675/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, pins] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', { sck: 'D6', cs: 'D5', miso: 'D4' }],
]) {
  test(`${board}: Adafruit MAX6675 reads the injected temperature, the open-thermocouple bit and a powered-off chip`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {};
    const script = [
      { match: /ready1\r?\n/, send: { device: 'tc', action: 'set', temperature: 300.6 } },
      { match: /ready2\r?\n/, send: { device: 'tc', action: 'set', open: true } },
      { match: /ready3\r?\n/, send: { device: 'tc', power: false } },
    ];
    let output = ''; let next = 0;
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['MAX6675 library@1.1.2'], duration: '10s', until: 'MAX6675 done', control,
      onSerial(chunk) {
        output += chunk;
        while (script[next]?.match.test(output)) control.send(script[next++].send);
      },
      circuit: { devices: [{ id: 'tc', type: 'max6675', pins, temperature: 123.25 }] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    assert.match(result.serial, /a 123\.25\r?\n/);
    // The conversion running when the value changed completes with the new input: 300.6 / 0.25 = 1202.4 → code 1202 = 300.50 °C.
    assert.match(result.serial, /b 300\.50\r?\n/);
    assert.match(result.serial, /b2 300\.50\r?\n/);
    assert.match(result.serial, /c nan\r?\n/, 'D2 set: the library returns NAN');
    assert.match(result.serial, /d 0\.00\r?\n/, 'no power: SO is not driven and the floating input reads 0');
    const s = result.devices.tc.state;
    assert.equal(s.open, true);
    assert.equal(result.devices.tc.level, 'device');
  });
}
