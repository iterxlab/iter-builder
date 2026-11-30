/**
 * [INPUT]: Real Arduino libraries and the corresponding I²C device models.
 * [OUTPUT]: UNO library transactions, model state and firmware readings. The ESP32-C3 halves are not run: the models are proven on UNO and the
 *           C3 shim's Wire call shapes keep one representative each (test/sim/CLAUDE.md).
 * [POS]: Targeted E3 firmware regression; ITERB_E2E=1 enables it.
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const boards = [
  { label: 'UNO', fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', pins: { sda: 'A4', scl: 'A5' } },
];

async function run(board, name, { lockedLibraries, sensor, stimuli = [], inject, duration = '4s' }) {
  const { fqbn, platformVersion, pins } = board;
  const ctx = await createContext({ quiet: true });
  const sketch = fileURLToPath(new URL('./sketches/e3_' + name + '/', import.meta.url));
  const control = inject ? {} : undefined;
  let output = ''; let injected = false;
  const onSerial = inject ? (chunk) => {
    if (injected) return;
    output += chunk;
    if (inject.match.test(output)) { control.send(inject.stimulus); injected = true; }
  } : undefined;
  const r = await simulate(ctx, {
    sketch, fqbn, platformVersion, lockedLibraries, duration, until: 'E3 done', control, onSerial,
    circuit: { devices: [{ id: 'part', pins, ...sensor }, { id: 'bus', type: 'i2c-monitor', pins }], stimuli },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  if (inject) assert.ok(injected, r.serial);
  assert.equal(r.devices.part.level, 'device');
  return r;
}

function busResponds(r, right, wrong) {
  const { addresses } = r.devices.bus.state;
  assert.ok(addresses[right]?.acked > 0, JSON.stringify(addresses));
  assert.ok(addresses[wrong]?.nacked > 0, JSON.stringify(addresses));
  assert.equal(addresses[wrong].acked, 0, JSON.stringify(addresses));
}

for (const board of boards) {
  test(board.label + ': E3 SH1106 U8g2 updates real panel pixels at the addressed controller', { skip: !enabled }, async () => {
    const r = await run(board, 'sh1106', { lockedLibraries: ['U8g2@2.36.19'], sensor: { type: 'sh1106' } });
    busResponds(r, '0x3c', '0x3d');
    const { on, frame } = r.devices.part.state;
    assert.equal(on, true);
    assert.deepEqual([frame.width, frame.height, frame.format], [128, 64, 'mono1-msb-rows']);
    // U8g2's SH1106 NONAME driver offsets the 128 columns by 2 in 132-column RAM.
    // Edge pixels expose a one-column shift, a wrap, or a wrong controller.
    const expected = Buffer.alloc(16 * 64);
    for (const [x, y] of [[0, 0], [127, 0], [1, 7], [126, 8], [0, 63], [127, 63]]) {
      expected[y * 16 + (x >> 3)] |= 0x80 >> (x & 7);
    }
    assert.deepEqual(Buffer.from(frame.data, 'base64'), expected);
  });
}
const busio = 'Adafruit BusIO@1.17.4';
const unified = 'Adafruit Unified Sensor@1.1.15';
const gfx = 'Adafruit GFX Library@1.13.0';
const ssd1306 = 'Adafruit SSD1306@2.5.17';
const mpuLibraries = ['Adafruit MPU6050@2.2.9', busio, unified, gfx, ssd1306];
const bmeLibraries = ['Adafruit BME280 Library@2.3.0', busio, unified];
const ahtLibraries = ['Adafruit AHTX0@2.0.6', busio, unified, 'Adafruit SH110X@2.1.15', gfx];
const rtcLibraries = ['RTClib@2.1.4', busio];
const inaLibraries = ['Adafruit INA219@1.2.3', busio, gfx, ssd1306, 'Adafruit NeoPixel@1.15.5'];

function sample(r, tag, expected, tolerance) {
  const line = r.serial.split(/\r?\n/).find((s) => s.startsWith(tag + ' '));
  assert.ok(line, r.serial);
  const got = line.split(' ').slice(1).map(Number);
  assert.equal(got.length, expected.length, line);
  for (const [i, want] of expected.entries()) {
    if (want === null) continue; // This test does not assert reverse-direction power semantics.
    assert.ok(Math.abs(got[i] - want) <= tolerance[i], tag + ': expected ' + want + ', got ' + got[i] + ' in ' + line);
  }
}

const firstReading = /first [^\r\n]+\r?\n/;
const change = (params) => ({ match: firstReading, stimulus: { device: 'part', action: 'set', ...params } });

for (const board of boards) {
  test(board.label + ': E3 MPU6050 Adafruit driver scales ADC codes and observes signed saturation', { skip: !enabled }, async () => {
    const r = await run(board, 'mpu6050', {
      lockedLibraries: mpuLibraries,
      sensor: { type: 'mpu6050', address: 0x69, ax: 1, ay: -0.5, az: 0.25, gx: 90, temperature: 25 },
      inject: change({ ax: 3, ay: -3 }),
    });
    busResponds(r, '0x69', '0x68');
    // MPU-6000/6050 product spec §6.1/§6.2: 16384 LSB/g and 131 LSB/(°/s);
    // Adafruit_MPU6050 2.2.9 converts to m/s² and rad/s, and uses raw/340+36.53 °C.
    const g = 9.80665;
    const temp = Math.round((25 - 36.53) * 340) / 340 + 36.53;
    sample(r, 'first', [g, -g / 2, Math.PI / 2, temp], [0.00002, 0.00002, 0.00002, 0.0002]);
    sample(r, 'second', [32767 / 16384 * g, -2 * g, Math.PI / 2, temp], [0.00002, 0.00002, 0.00002, 0.0002]);
    const state = r.devices.part.state;
    assert.deepEqual([state.accelRange, state.gyroRange, state.raw.ax, state.raw.ay, state.raw.gx], [2, 250, 32767, -32768, 11790]);
    assert.ok(state.reads >= 2);
  });

  test(board.label + ': E3 BME280 Adafruit driver compensates forced conversions on the SDO-low address', { skip: !enabled }, async () => {
    const r = await run(board, 'bme280', {
      lockedLibraries: bmeLibraries,
      sensor: { type: 'bme280', temperature: 25.08, pressure: 1006.53, humidity: 50 },
      inject: change({ temperature: -10, pressure: 800, humidity: 100 }),
    });
    busResponds(r, '0x76', '0x77');
    // Bosch BME280 compensation: library reports °C, Pa (100 Pa per input hPa), %RH.
    // Whole-hundredth °C and integer raw codes quantize the inverse model before the library reads.
    sample(r, 'first', [25.08, 100653, 50], [0.011, 2, 0.05]);
    sample(r, 'second', [-10, 80000, 100], [0.011, 2, 0.05]);
    const state = r.devices.part.state;
    assert.equal(state.mode, 'sleep');
    assert.deepEqual(state.oversampling, { temperature: 1, pressure: 1, humidity: 1 });
    assert.ok(state.conversions >= 2);
  });

  for (const [model, calibrated] of [['aht10', false], ['aht20', true]]) {
    test(board.label + ': E3 AHT ' + model + ' Adafruit driver decodes 20-bit boundary readings', { skip: !enabled }, async () => {
      const r = await run(board, 'aht', {
        lockedLibraries: ahtLibraries,
        sensor: { type: 'aht', model, calibrated, temperature: 23.5, humidity: 43.125 },
        inject: change({ temperature: -5, humidity: 100 }),
      });
      busResponds(r, '0x38', '0x39');
      const raw = (fraction) => Math.min(0xfffff, Math.round(fraction * 2 ** 20));
      // Adafruit AHTX0 2.0.6 getEvent: 20-bit humidity times 100 and temperature times 200 minus 50.
      const humidity = (n) => raw(n / 100) * 100 / 2 ** 20;
      const temperature = (n) => raw((n + 50) / 200) * 200 / 2 ** 20 - 50;
      sample(r, 'first', [temperature(23.5), humidity(43.125)], [0.0001, 0.0001]);
      sample(r, 'second', [temperature(-5), humidity(100)], [0.0001, 0.0001]);
      const state = r.devices.part.state;
      assert.deepEqual([state.calibrated, state.rawHumidity, state.rawTemperature], [true, 0xfffff, raw(45 / 200)]);
      assert.equal(state.measurements, 2);
      assert.equal(state.reads, 2);
    });
  }

  test(board.label + ': E3 AHT uncalibrated AHT20 rejects the AHTX0 library initialization', { skip: !enabled }, async () => {
    const r = await run(board, 'aht', {
      lockedLibraries: ahtLibraries, sensor: { type: 'aht', model: 'aht20', calibrated: false },
    });
    busResponds(r, '0x38', '0x39');
    assert.match(r.serial, /aht init rejected\r?\n/);
    assert.doesNotMatch(r.serial, /first |second /);
    // AHTX0 sends 0xE1; Aosong's AHT20 initialization in the product manual is 0xBE,0x08,0x00.
    assert.ok(r.devices.bus.state.recent.some((txn) =>
      txn.address === 0x38 && txn.ack && txn.bytes.join(',') === '225,8,0'), JSON.stringify(r.devices.bus.state.recent));
    assert.deepEqual([r.devices.part.state.calibrated, r.devices.part.state.measurements], [false, 0]);
  });

  test(board.label + ': E3 DS1307 RTClib starts a halted clock, rolls into leap day and reads back NVRAM', { skip: !enabled }, async () => {
    const r = await run(board, 'ds1307', {
      lockedLibraries: rtcLibraries,
      sensor: { type: 'ds1307' },
      stimuli: [{ at: 0, device: 'part', power: false }],
      inject: { match: /rtc absent\r?\n/, stimulus: { device: 'part', power: true } },
    });
    const address = r.devices.bus.state.addresses['0x68'];
    assert.ok(address?.nacked > 0 && address.acked > 0, JSON.stringify(address));
    assert.match(r.serial, /ram A5\r?\ndate 2024 2 29 0 0 0/);
    // DS1307 registers 0..6 are BCD time/date (weekday checked separately by RTClib);
    // RTClib 2.1.4 uses the NVRAM base at 0x08 and clears CH by writing seconds.
    const state = r.devices.part.state;
    assert.equal(state.running, true);
    assert.equal(state.flags.ch, false);
    assert.deepEqual(state.registers.slice(0, 3), [0, 0, 0]);
    assert.deepEqual(state.registers.slice(4, 7), [0x29, 0x02, 0x24]);
    assert.equal(state.registers[0x08 + 7], 0xa5);
  });

  test(board.label + ': E3 INA219 Adafruit driver reads calibrated current and signed shunt limit', { skip: !enabled }, async () => {
    const r = await run(board, 'ina219', {
      lockedLibraries: inaLibraries,
      sensor: { type: 'ina219', volts: 12, amps: 0.5, ohms: 0.1 },
      inject: change({ amps: -4 }),
    });
    busResponds(r, '0x40', '0x41');
    // TI INA219: 4 mV bus LSB, 10 µV shunt LSB, PGA ±320 mV.
    // Adafruit INA219 1.2.3 setCalibration_32V_2A: CAL=4096, 100 µA current LSB, 2 mW power LSB.
    sample(r, 'first', [12, 50, 500, 6000], [0.001, 0.001, 0.01, 2]);
    sample(r, 'second', [12, -320, -3200, null], [0.001, 0.001, 0.01, 0]);
    const state = r.devices.part.state;
    assert.deepEqual([state.registers.calibration, state.busRaw, state.shuntRaw, state.currentRaw], [4096, 3000, -32000, -32000]);
  });
}