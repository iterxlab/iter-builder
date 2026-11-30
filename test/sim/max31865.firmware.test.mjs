/**
 * [INPUT]: Public simulate API, Adafruit MAX31865 library 1.6.2 (with Adafruit BusIO 1.17.4) and the e7_max31865 sketch.
 * [OUTPUT]: UNO / ESP32-C3 evidence for the max31865 descriptor device over hardware SPI (SPI_MODE1) and, on UNO, the library's software
 *           SPI (mode 1 bit-banged): 1-shot conversions of an injected PT100 temperature, the open element (full scale, high threshold D7,
 *           fault cycle D5), the shorted element (zero, low threshold D6), an overvoltage (D2, conversions halted) and a powered-off chip.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Expected codes come from MAX31865 19-6478 Rev 3 (Temperature Conversion:
 *        Callendar-Van Dusen; RTD data = R / RREF × 2^15, rounded as in Table 9; Tables 6, 7 and 10), not from the model.
 *        Software SPI runs on UNO only: Adafruit BusIO's software SPI uses direct GPIO register I/O on ESP32 (BUSIO_USE_FAST_PINIO),
 *        which the ESP firmware shim does not see.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e7_max31865/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

/* 手册公式（Temperature Conversion 节）：R(T) = R0 (1 + aT + bT²)（T ≥ 0），码 = round(R / RREF × 32768) */
const code = (t, r0 = 100, rRef = 430) => Math.round((r0 * (1 + 3.90830e-3 * t - 5.77500e-7 * t * t)) / rRef * 32768);
const line = (serial, tag) => {
  const m = new RegExp(String.raw`(?:^|\n)${tag} raw (\d+) t (\S+) fault (\d+)\r?\n`).exec(serial);
  assert.ok(m, `no "${tag}" line in\n${serial}`);
  return { raw: Number(m[1]), t: Number(m[2]), fault: Number(m[3]) };
};

for (const [board, fqbn, platformVersion, hwPins, swPins] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', { mosi: 'D11', sck: 'D13', cs: 'D10', miso: 'D12' }, { cs: 'D4', mosi: 'D5', miso: 'D6', sck: 'D7' }],
  ['ESP32-C3', 'esp32:esp32:esp32c3', '3.3.12', { mosi: 'GPIO6', sck: 'GPIO4', cs: 'GPIO7', miso: 'GPIO5' }, null],
]) {
  test(`${board}: Adafruit MAX31865 reads a PT100 and its faults through the max31865 descriptor device`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {};
    const both = (args) => [{ device: 'hw', action: 'set', ...args }, ...(swPins ? [{ device: 'sw', action: 'set', ...args }] : [])];
    const script = [
      { match: /ready1\r?\n/, send: both({ temperature: 150.5 }) },
      { match: /ready2\r?\n/, send: both({ open: true }) },
      { match: /ready3\r?\n/, send: both({ open: false, shorted: true }) },
      { match: /ready4\r?\n/, send: both({ shorted: false, overvoltage: true }) },
      { match: /ready5\r?\n/, send: [{ device: 'hw', power: false }] },
    ];
    let output = ''; let next = 0;
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['Adafruit MAX31865 library@1.6.2', 'Adafruit BusIO@1.17.4'], duration: '15s', until: 'MAX31865 done', control,
      onSerial(chunk) {
        output += chunk;
        while (script[next]?.match.test(output)) for (const s of script[next++].send) control.send(s);
      },
      circuit: { devices: [
        { id: 'hw', type: 'max31865', pins: hwPins, temperature: 25 },
        ...(swPins ? [{ id: 'sw', type: 'max31865', pins: swPins, temperature: 25 }] : []),
      ] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    for (const prefix of swPins ? ['', 'sw '] : ['']) {
      const at = (tag) => line(result.serial, `${prefix}${tag}`);
      const a = at('a');
      assert.equal(a.raw, code(25));
      assert.ok(Math.abs(a.t - 25) < 0.05, `the library's inverse gives ${a.t} °C`);
      assert.equal(a.fault, 0);
      const b = at('b');
      assert.equal(b.raw, code(150.5));
      assert.ok(Math.abs(b.t - 150.5) < 0.05, `${b.t} °C`);
      // Open element: full scale ≥ the high threshold FFFFh (D7); the automatic fault cycle adds REFIN- > 0.85 × VBIAS (D5).
      assert.deepEqual([at('c').raw, at('c').fault], [32767, 0x80 | 0x20]);
      // Shorted element: zero ≤ the low threshold 0000h (D6).
      assert.deepEqual([at('d').raw, at('d').fault], [0, 0x40]);
      // Overvoltage: D2 is set again right after the library clears it, and the ADC keeps the last result.
      assert.deepEqual([at('e').raw, at('e').fault], [0, 0x04]);
    }
    // Powered off: SDO undriven, hardware SPI reads the idle 0xFF bytes.
    assert.deepEqual([line(result.serial, 'f').raw, line(result.serial, 'f').fault], [32767, 255]);
    assert.equal(result.devices.hw.level, 'device');
    assert.equal(result.devices.hw.state.unmodeled, 0);
  });
}
