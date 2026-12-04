/**
 * [INPUT]: TI ADS1118 Ultrasmall, Low-Power, SPI-Compatible, 16-Bit Analog-to-Digital Converter with Internal Reference and Temperature Sensor,
 *          SBAS457F (September 2019), §§9.3–9.6. World harness and w2m_ads1118 firmware.
 * [OUTPUT]: Offline catalog, SPI, timing and power tests, plus a gated Arduino UNO library simulation.
 * [POS]: test/sim device acceptance tests. Local registration also works before coordinator integration.
 * [PROTOCOL]: Update this header when behavior changes and check AGENTS.md.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import defaultDefinition, { ads1118 } from '../../src/sim/devices/described/ads1118.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { be16, oneSpi } from './described-harness.mjs';
import { BOARDS, numbers } from './described-firmware.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(ads1118.type)) {
    DEVICE_TYPES.set(ads1118.type, ads1118);
    temporarilyRegistered.push(ads1118.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const reset = {
  ain0: 0, ain1: 0, ain2: 0, ain3: 0, temperature: 25, config: 0x058b,
  dataReg: 0, mux: 0, pgaFsr: 2.048, dataRate: 128, tsMode: false,
  singleShot: true, converting: false, conversions: 0, unmodeled: 0,
};
const fixture = (extra) => oneSpi('ads1118', extra);
const transfer = (w, ...words) => w.txn(words.flatMap(be16), 1);
const set = (w, values) => w.send({ device: 'd', action: 'set', ...values });

test('ADS1118 catalog, validated inputs and JSON state agree through loadCircuit and createWorld', async () => {
  const def = DEVICE_TYPES.get('ads1118');
  assert.equal(def, defaultDefinition);
  assert.deepEqual(def.chips, ['ADS1118']);
  assert.equal(def.chipsBy, undefined);
  assert.deepEqual(def.needs, ['spi']);
  assert.deepEqual(def.pins, ['mosi', 'sck', 'cs']);
  assert.deepEqual(def.optionalPins, ['miso']);
  assert.deepEqual(def.actions, ['set']);
  for (const action of def.actions.filter((a) => a !== 'set')) assert.equal(typeof def.validate?.[action], 'function');
  const pins = { mosi: 'M', sck: 'S', cs: 'C' };
  const device = { id: 'd', type: def.type, pins };
  const w = await fixture({ pins }); // harness constructs the real circuit and world
  const state = w.state();
  assert.deepEqual(state, reset);
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  assert.deepEqual(def.observations.map((o) => o.path).sort(), Object.keys(state).sort());
  for (const { path, type } of def.observations) assert.equal(typeof state[path], type, path);
  assert.deepEqual(Object.keys(def.setParams).sort(), ['ain0', 'ain1', 'ain2', 'ain3', 'temperature']);
  for (const [name, spec] of Object.entries(def.setParams)) {
    const temp = name === 'temperature';
    assert.ok(spec.description.trim());
    assert.equal(spec.unit, temp ? '°C' : 'V');
    assert.deepEqual([spec.min, spec.max, spec.default], temp ? [-40, 125, 25] : [-6.144, 6.144, 0]);
    for (const value of [spec.min, spec.max]) set(w, { [name]: value });
    for (const value of [spec.max + 1, String(spec.min)]) {
      await assert.rejects(loadCircuit({ devices: [device], stimuli: [{ device: 'd', action: 'set', [name]: value }] }),
        { code: 'SIM_CIRCUIT_INVALID' });
    }
  }
  assert.deepEqual(transfer(w, 0x85eb), [0xff, 0xff], 'MISO optional on a write-only connection');
  w.advance(1163);
  assert.equal(w.state().conversions, 1);
});

test('16/32-bit frames, valid NOP, reserved bit, SS strobe and CS truncation', async () => {
  const w = await fixture({ ain0: 1.25, ain1: 0.75 });
  assert.deepEqual(transfer(w, 0, 0), [0, 0, 0x05, 0x8b]);
  for (const invalid of [0xfff8, 0xfffc, 0xffff]) {
    assert.deepEqual(transfer(w, invalid, invalid), [0, 0, 0x05, 0x8b]);
  }
  w.txn([0xc3], 1);
  assert.equal(w.state().config, 0x058b);
  assert.deepEqual(transfer(w, 0x43e2, 0), [0, 0, 0x43, 0xe3], 'SS=0 programs single-shot without starting');
  w.advance(2000);
  assert.equal(w.state().conversions, 0);
  assert.deepEqual(transfer(w, 0xc3e2, 0xc3e2), [0, 0, 0x43, 0xe3]);
  w.advance(1162);
  assert.deepEqual(transfer(w, 0xc3e2), [0, 0], 'SS while busy leaves deadline intact');
  assert.equal(w.state().converting, true);
  w.advance(1);
  assert.deepEqual(transfer(w, 0, 0xffff), [0x27, 0x10, 0x43, 0xe3]);
  w.advance(5000);
  assert.equal(w.state().converting, false);
  assert.equal(w.state().conversions, 1);
  assert.equal(w.state().unmodeled, 0);
});

test('all eight mux routes select the specified single-ended or differential voltage', async () => {
  const w = await fixture({ ain0: 0.25, ain1: 0.75, ain2: -0.5, ain3: 0.125 });
  const codes = [-4000, 1000, 5000, -5000, 2000, 6000, -4000, 1000];
  for (const [mux, code] of codes.entries()) {
    transfer(w, 0x83eb | (mux << 12));
    w.advance(1163);
    assert.equal(w.state().mux, mux);
    assert.deepEqual(transfer(w, 0), be16(code));
  }
});

test('all PGA ranges and data rates, exact single-shot deadline, saturation and rounding', async () => {
  const w = await fixture({ ain0: 0.192 });
  const fsrs = [6.144, 4.096, 2.048, 1.024, 0.512, 0.256, 0.256, 0.256];
  const rates = [8, 16, 32, 64, 128, 250, 475, 860];
  const codes = [1024, 1536, 3072, 6144, 12288, 24576, 24576, 24576];
  for (const [i, sps] of rates.entries()) {
    transfer(w, 0xc10b | (i << 9) | (i << 5));
    assert.equal(w.state().dataRate, sps);
    assert.equal(w.state().pgaFsr, fsrs[i]);
    w.advance(Math.round(1e6 / sps) - 1);
    assert.equal(w.state().conversions, i);
    w.advance(1);
    assert.equal(w.state().conversions, i + 1);
    assert.deepEqual(transfer(w, 0), be16(codes[i]));
  }
  for (const [volts, code] of [[6.144, 0x7fff], [-6.144, 0x8000], [0.000015, 2], [-0.000015, -2]]) {
    set(w, { ain0: volts });
    transfer(w, 0xcfeb);
    w.advance(1163);
    assert.deepEqual(transfer(w, 0), be16(code));
  }
});

test('live die temperature uses signed 14-bit left-aligned codes at both limits and across zero', async () => {
  const w = await fixture();
  for (const [temperature, word] of [[25, 0x0c80], [-12.5, 0xf9c0], [-0.03125, 0xfffc],
    [0, 0], [0.05, 0x0008], [-40, 0xec00], [125, 0x3e80]]) {
    set(w, { temperature });
    transfer(w, 0x85fb);
    w.advance(1163);
    assert.equal(w.state().tsMode, true);
    assert.equal(w.state().dataReg, word);
    assert.deepEqual(transfer(w, 0), be16(word));
  }
});

test('continuous mode completes its active configuration, picks up new settings and powers down', async () => {
  const w = await fixture({ ain0: 1.25, temperature: -12.5 });
  transfer(w, 0x428b); // AIN0, ±4.096 V, 128 SPS
  w.advance(7812);
  assert.equal(w.state().conversions, 0);
  w.advance(1);
  assert.equal(w.state().dataReg, 10000);
  set(w, { ain0: -0.5 });
  transfer(w, 0x00fb); // temperature, 860 SPS, effective on the next conversion
  w.advance(7813);
  assert.equal(w.state().dataReg, 0xf060);
  assert.equal(w.state().converting, true);
  transfer(w, 0x01fb); // finish active conversion then power down
  w.advance(1162);
  assert.equal(w.state().conversions, 2);
  w.advance(1);
  assert.equal(w.state().dataReg, 0xf9c0);
  assert.equal(w.state().converting, false);
  w.advance(10000);
  assert.equal(w.state().conversions, 3);
});

test('unsupported SPI modes count once per selection and cannot configure the converter', async () => {
  const w = await fixture();
  for (const [i, mode] of [0, 2, 3].entries()) {
    assert.deepEqual(w.txn([0x85, 0xfb, 0x85, 0xfb], mode), Array(4).fill(0xff));
    assert.deepEqual(w.state(), { ...reset, unmodeled: i + 1 });
  }
  assert.deepEqual(transfer(w, 0, 0), [0, 0, 5, 0x8b]);
});

test('power-cycling cancels in-flight work, restores registers and retains physical inputs', async () => {
  const w = await fixture();
  set(w, { temperature: -12.5 });
  transfer(w, 0x00fb);
  w.advance(1163);
  assert.equal(w.state().dataReg, 0xf9c0);
  w.send({ device: 'd', power: false });
  assert.deepEqual(transfer(w, 0x85eb), [0xff, 0xff]);
  w.advance(100);
  w.send({ device: 'd', power: true });
  w.advance(5000); // pending pre-reset conversion must not fire in the new power cycle
  assert.deepEqual(w.state(), { ...reset, temperature: -12.5, conversions: 1 });
  assert.deepEqual(transfer(w, 0, 0), [0, 0, 5, 0x8b]);
  transfer(w, 0x85fb);
  w.advance(1163);
  assert.equal(w.state().dataReg, 0xf9c0);
});

test('GPIO SPI mode 1, DRDY polling, coherent read across a conversion and deselected MISO pull-up', async () => {
  let time = 0;
  const pins = BOARDS.uno.spi;
  const port = new McuPort({
    engine: 'fixture', caps: ['gpio-in', 'gpio-out', 'spi', 'edges'], resolve: (name) => name,
    hw: { nowUs: () => time, input() {}, spiIndex: () => 0 }, buses: { spi: 1 },
  });
  port.powered = true;
  const circuit = await loadCircuit({ devices: [{ type: 'ads1118', id: 'adc', pins, ain0: 1.25 }] });
  const world = createWorld({ port, circuit });
  const drive = (pin, level) => port.driver(pins[pin], level, null);
  const miso = () => port.level(pins.miso);
  function byte(value) {
    let result = 0;
    for (let bit = 7; bit >= 0; bit--) {
      drive('sck', 1);
      drive('mosi', (value >> bit) & 1);
      drive('sck', 0);
      assert.ok(miso() === 0 || miso() === 1);
      result = (result << 1) | miso();
    }
    return result;
  }
  drive('sck', 0);
  drive('cs', 1);
  assert.equal(miso(), 1);
  drive('cs', 0);
  assert.deepEqual([0xc3, 0xe2, 0, 0].map(byte), [0, 0, 0x43, 0xe3]);
  drive('cs', 1);
  assert.equal(miso(), null, 'PULL_UP_EN=0 releases the deselected MISO');
  drive('cs', 0);
  assert.equal(miso(), 1);
  time = 1162; port.fireDue();
  assert.equal(miso(), 1);
  time++; port.fireDue();
  assert.equal(miso(), 0);
  assert.deepEqual([0x85, 0xfa].map(byte), [0x27, 0x10]); // start temperature conversion
  drive('cs', 1);
  drive('cs', 0);
  assert.equal(byte(0), 0x27);
  time += 1163; port.fireDue();
  assert.equal(byte(0), 0x10, 'both bytes come from the same conversion');
  drive('cs', 1);
  drive('cs', 0);
  assert.deepEqual([0, 0, 0, 0].map(byte), [0x0c, 0x80, 5, 0xfb]);
  drive('cs', 1);
  assert.equal(miso(), 1);
  assert.equal(world.report().adc.state.unmodeled, 0);
});

test('UNO reads ADS1118 voltages and temperature before and after a live stimulus', {
  skip: process.env.ITERB_E2E !== '1',
}, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {};
  let serial = '', sent = false;
  const r = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/w2m_ads1118/', import.meta.url)),
    fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['ADS1118 library@1.0.3'],
    duration: '5s', until: 'W2M done', control,
    circuit: { devices: [{ id: 'adc', type: 'ads1118', pins: BOARDS.uno.spi, ain0: 1.25, ain1: 0.5, temperature: 25.25 }] },
    onSerial(chunk) {
      serial += chunk;
      if (!sent && /ready1\r?\n/.test(serial)) {
        sent = true;
        control.send({ device: 'adc', action: 'set', ain0: 0.375, ain1: 1.125, temperature: -12.5 });
      }
    },
  });
  assert.equal(sent, true, r.serial);
  assert.equal(r.stoppedBy, 'until', r.serial);
  const lines = r.serial.split(/\r?\n/);
  for (const [tag, expected] of [['v1', [1250, 750, 25.25]], ['v2', [375, -750, -12.5]]]) {
    const readings = numbers(lines, tag);
    assert.equal(readings.length, 3, r.serial);
    for (const [i, tolerance] of [1, 1, 0.05].entries()) {
      assert.ok(Math.abs(readings[i] - expected[i]) <= tolerance, r.serial);
    }
  }
  assert.equal(r.devices.adc.level, 'device');
  assert.equal(r.devices.adc.state.unmodeled, 0);
});
