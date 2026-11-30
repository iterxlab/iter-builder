/**
 * [INPUT]: Public simulate API, Adafruit BME680 Library 2.0.6 (Bosch BME68x Sensor API inside, with Adafruit BusIO 1.17.4 and Unified Sensor 1.1.15),
 *          the e3_bme680 (I2C) and e3_bme680_spi sketches on UNO.
 * [OUTPUT]: Real-firmware evidence that the library recognises a BME688 by variant_id, starts the gas conversion with run_gas_h (ctrl_gas_1<5>),
 *           reads gas field 0 at 0x2C/0x2D and converts it with the BME688 formula: temperature, pressure, humidity and gas resistance come back
 *           before and after a host set, over I2C and SPI.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Gas tolerance: half an ADC step of BME688-DS000 3.7 (R x 3 / var2 / 2 ≈ 0.04 %) plus float rounding.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const libs = ['Adafruit BME680 Library@2.0.6', 'Adafruit BusIO@1.17.4', 'Adafruit Unified Sensor@1.1.15'];

for (const [type, sketch, pins, extra] of [
  ['bme688', 'e3_bme680', { sda: 'A4', scl: 'A5' }, { address: 0x76 }],
  ['bme688-spi', 'e3_bme680_spi', { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10' }, {}],
]) {
  test(`UNO: Adafruit BME680 2.0.6 drives a ${type} through the BME688 variant path`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {}; let output = ''; let changed = false;
    const r = await simulate(ctx, {
      sketch: fileURLToPath(new URL(`./sketches/${sketch}/`, import.meta.url)),
      fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: libs, duration: '5s', until: 'E3 done', control,
      onSerial(chunk) {
        output += chunk;
        if (!changed && /first [^\r\n]+[\r\n]/.test(output)) { changed = true; control.send({ device: 'g', action: 'set', temperature: -10, pressure: 800, humidity: 100, gas: 2.5e6 }); }
      },
      circuit: { devices: [{ id: 'g', type, pins, temperature: 25, pressure: 1000, humidity: 50, gas: 100000, ...extra }] },
    });
    assert.equal(r.stoppedBy, 'until', r.serial);
    const values = (tag) => { const line = r.serial.split(/\r?\n/).find((l) => l.startsWith(`${tag} `)); assert.ok(line, r.serial); return line.split(' ').slice(1).map(Number); };
    const check = (got, want, tol) => want.forEach((w, i) => assert.ok(Math.abs(got[i] - w) <= tol[i], `${i}: ${got[i]} vs ${w}\n${r.serial}`));
    check(values('first'), [25, 100000, 50, 100000], [0.02, 3, 0.1, 100000 * 0.0004 + 1]);
    check(values('second'), [-10, 80000, 100, 2.5e6], [0.02, 3, 0.1, 2.5e6 * 0.0004 + 1]);
    const s = r.devices.g.state;
    assert.deepEqual([s.gasValid, s.heatStable, s.heater.runGas, s.unmodeled], [true, true, true, 0]);
  });
}
