/** Real Adafruit libraries on UNO. MCU GPIO/ADC reads prove that writes reach wired pins, not just model state.
 *  The ESP32-C3 half is not run: the model is proven on UNO and the C3 shim's bus call shapes keep one representative each (test/sim/CLAUDE.md). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
const enabled = process.env.ITERB_E2E === '1';
const models = [
  ['pcf8574', 'Adafruit PCF8574@1.1.2', { p0: 4, p1: 5, int: 6 }, /pcf 0 1 0 0 1\r?\n/],
  ['mcp23017', 'Adafruit MCP23017 Arduino Library@2.3.2', { gpa0: 4, gpb0: 5 }, /mcp 0 1 0 1\r?\n/],
  ['pca9685', 'Adafruit PWM Servo Driver Library@3.0.3', { out0: 4, oe: 5 }, /pwm 24 1 1\r?\nlevels 1 0 0\r?\n/],
  ['mcp4725', 'Adafruit MCP4725@2.0.2', {}, null],
];
for (const [board, fqbn, platformVersion, sda, scl] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', 'A4', 'A5'],
]) for (const [type, library, connected, expected] of models) {
  test(`${board}: ${library} drives ${type} pins and detects an absent or unpowered chip`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {}; let serial = ''; let off = false; let on = false;
    const pins = { sda, scl, ...Object.fromEntries(Object.entries(connected).map(([key, n]) => [key, `D${n}`])) };
    if (type === 'mcp4725') pins.out = 'A0';
    if (type === 'pca9685') pins.out1 = 'net:servo';
    const result = await simulate(ctx, {
      sketch: fileURLToPath(new URL(`./sketches/e5_${type}/`, import.meta.url)), fqbn, platformVersion,
      lockedLibraries: [library, 'Adafruit BusIO@1.17.4'], duration: '5s', until: 'register-pins done', control,
      onSerial(chunk) {
        serial += chunk;
        if (!off && /power-off\r?\n/.test(serial)) { off = true; control.send({ device: 'chip', power: false }); }
        if (!on && /power-on\r?\n/.test(serial)) { on = true; control.send({ device: 'chip', power: true }); }
      },
      circuit: { devices: [{ id: 'chip', type, pins, ...(type === 'mcp4725' ? { vdd: 5 } : {}) }] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    assert.match(result.serial, /begin 1\r?\n/);
    assert.match(result.serial, /absent 0\r?\n/);
    assert.match(result.serial, /off 1\r?\n/);
    assert.match(result.serial, /restored 1\r?\n/);
    if (expected) assert.match(result.serial, expected);
    if (type === 'mcp4725') {
      const values = [...result.serial.matchAll(/(?:adc|mv) (\d+)/g)].map((m) => Number(m[1]));
      assert.deepEqual(values, [256, 768, 1023], result.serial);
    }
    assert.equal(result.devices.chip.level, 'device');
    if (type !== 'pcf8574') assert.equal(result.devices.chip.state.unmodeled, 0);
  });
}
