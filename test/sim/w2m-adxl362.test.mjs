/**
 * [INPUT]: ADXL362 device definition, SPI world harness and official ADXL362@1.5.0 Arduino library.
 * [OUTPUT]: Offline catalog, timing and protocol checks plus a gated Uno firmware simulation.
 * [POS]: Simulator acceptance tests for the hand-written ADXL362 peripheral.
 * [PROTOCOL]: Analog Devices ADXL362, Micropower, 3-Axis, ±2 g/±4 g/±8 g Digital Output MEMS Accelerometer,
 *             Rev. F, Specifications, Serial Communications, Register Map (Table 11), FIFO Modes and Interrupts.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import adxl362, { adxl362 as named } from '../../src/sim/devices/described/adxl362.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { BOARDS, numbers } from './described-firmware.mjs';
import { le16, oneSpi } from './described-harness.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(adxl362.type)) {
    DEVICE_TYPES.set(adxl362.type, adxl362);
    temporarilyRegistered.push(adxl362.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const device = (extra) => oneSpi('adxl362', extra);
const read = (w, address, count = 1) => w.txn([0x0b, address, ...Array(count).fill(0)]).slice(2);
const write = (w, address, ...bytes) => w.txn([0x0a, address, ...bytes]);
const fifo = (w, count) => w.txn([0x0d, ...Array(count).fill(0)]).slice(1);
const pins = { mosi: 'M', miso: 'I', sck: 'S', cs: 'C' };
const initial = {
  x: 0, y: 0, z: 1, temperature: 25, measuring: false, rangeG: 2, odrHz: 100, status: 0x40,
  dataX: 0, dataY: 0, dataZ: 0, dataTemp: 0, measurements: 0, reads: 0, writes: 0, unmodeled: 0,
};

test('catalog declares the chip, SPI pins, writable quantities and every JSON state field', async () => {
  const def = DEVICE_TYPES.get('adxl362');
  assert.equal(def, named);
  assert.equal(def, adxl362);
  assert.deepEqual(def.chips, ['ADXL362']);
  assert.equal(def.chipsBy, undefined);
  assert.deepEqual(def.needs, ['spi']);
  assert.deepEqual(def.pins, ['mosi', 'sck', 'cs']);
  assert.deepEqual(def.optionalPins, ['miso', 'int1', 'int2']);
  assert.deepEqual(def.actions, ['set']);
  for (const action of def.actions.filter((a) => a !== 'set')) assert.equal(typeof def.validate?.[action], 'function');
  assert.deepEqual(Object.keys(def.setParams).sort(), ['temperature', 'x', 'y', 'z']);
  for (const [k, spec] of Object.entries(def.setParams)) {
    assert.ok(spec.description.trim());
    assert.equal(spec.unit, k === 'temperature' ? '°C' : 'g');
    assert.deepEqual([spec.min, spec.max, spec.default],
      k === 'temperature' ? [-40, 85, 25] : [-8, 8, k === 'z' ? 1 : 0]);
  }
  const state = (await device()).state(); // oneSpi creates the world from a loadCircuit-validated circuit.
  assert.deepEqual(state, initial);
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  assert.deepEqual(def.observations.map((o) => o.path).sort(), Object.keys(state).sort());
  for (const { path, type } of def.observations) assert.equal(typeof state[path], type);
  for (const invalid of [{ x: 8.1 }, { y: '-1' }, { temperature: 86 }]) {
    await assert.rejects(loadCircuit({
      devices: [{ id: 'd', type: 'adxl362', pins }], stimuli: [{ device: 'd', action: 'set', ...invalid }],
    }), { code: 'SIM_CIRCUIT_INVALID' });
  }
});

test('reset map, read-only protection, CS framing, sequential writes and keyed soft reset', async () => {
  const w = await device();
  const ids = [0xad, 0x1d, 0xf2, 1];
  assert.deepEqual(w.txn([0x0b, 0, 0, 0, 0, 0]), [0xff, 0xff, ...ids]);
  for (const [address, values] of [[0, ids], [8, [0, 0, 0, 0x40, ...Array(10).fill(0)]]]) {
    write(w, address, ...values.map(() => 0xff));
    assert.deepEqual(read(w, address, values.length), values);
  }
  const defaults = [...Array(12).fill(0), 0x13, 0, 0];
  assert.deepEqual(read(w, 0x20, defaults.length), defaults);
  assert.deepEqual(fifo(w, 4), [0, 0, 0, 0]);
  w.txn([0x0a]);
  w.txn([0x0a, 0x2d]);
  assert.equal(w.state().measuring, false);
  const config = [1, 2, 3, 4, 5, 6, 7, 0, 1, 10, 11, 12, 0x55, 2, 1];
  write(w, 0x20, ...config);
  assert.deepEqual(read(w, 0x20, config.length), config);
  w.advance(2500);
  assert.equal(w.state().measurements, 1);
  write(w, 0x1f, 0x51);
  assert.equal(w.state().measuring, true);
  write(w, 0x1f, 0x52);
  assert.deepEqual(read(w, 0x20, defaults.length), defaults);
  assert.deepEqual(read(w, 8, 6), [0, 0, 0, 0x40, 0, 0]);
  assert.deepEqual(read(w, 0x0e, 8), Array(8).fill(0));
  w.advance(100_000);
  assert.equal(w.state().measurements, 1);
  assert.equal(w.state().unmodeled, 0);
});

test('ODR timers latch signed samples, clamp every range and stop on standby or power loss', async () => {
  const w = await device({ x: -8, y: 8, z: -0.5, temperature: -32.5 });
  for (const [bits, range, data] of [
    [0, 2, [-2048, 2047, -500, -500]], [1, 4, [-2048, 2047, -250, -500]],
    [2, 8, [-2000, 2000, -125, -500]], [3, 8, [-2000, 2000, -125, -500]],
  ]) {
    write(w, 0x2c, (bits << 6) | 3, 2);
    w.advance(10_000);
    assert.equal(w.state().rangeG, range);
    assert.deepEqual(read(w, 0x0b), [0x41]);
    assert.deepEqual(read(w, 8, 3), data.slice(0, 3).map((v) => (v >> 4) & 0xff));
    assert.deepEqual(read(w, 0x0b), [0x40]);
    assert.deepEqual(read(w, 0x0e, 8), data.flatMap(le16));
    write(w, 0x2d, 0);
  }
  for (const [i, hz] of [12.5, 25, 50, 100, 200, 400, 400, 400].entries()) {
    write(w, 0x2c, i, 2);
    const before = w.state().measurements;
    w.advance(1e6 / hz - 1);
    assert.equal(w.state().odrHz, hz);
    assert.equal(w.state().measurements, before);
    w.advance(1);
    assert.equal(w.state().measurements, before + 1);
  }
  w.send({ device: 'd', action: 'set', x: 0.75, y: -1.25, z: 0.5, temperature: 32.5 });
  assert.equal(w.state().dataX, -2048);
  w.advance(2500);
  assert.deepEqual(read(w, 0x0e, 8), [750, -1250, 500, 500].flatMap(le16));
  for (const mode of [0, 1, 3]) {
    write(w, 0x2d, mode);
    const count = w.state().measurements;
    w.advance(100_000);
    assert.equal(w.state().measuring, false);
    assert.equal(w.state().measurements, count);
  }
  write(w, 0x2d, 2);
  w.advance(1000);
  w.send({ device: 'd', power: false });
  assert.deepEqual(read(w, 0), [0xff]);
  w.send({ device: 'd', action: 'set', z: -1 });
  w.send({ device: 'd', power: true });
  assert.deepEqual(read(w, 0x2c, 2), [0x13, 0]);
  const count = w.state().measurements;
  write(w, 0x2d, 2);
  w.advance(9999);
  assert.equal(w.state().measurements, count);
  w.advance(1);
  assert.deepEqual(read(w, 0x0e, 8), [750, -1250, -1000, 500].flatMap(le16));
  assert.equal(w.state().unmodeled, 0);
});

test('FIFO uses little-endian tagged words and discards a partial word on deselect', async () => {
  const w = await device({ x: -1, y: 0.5, z: -0.25, temperature: 32.5 });
  write(w, 0x28, 6, 4);
  write(w, 0x2d, 2);
  w.advance(10_000);
  assert.deepEqual(read(w, 0x0b, 3), [0x47, 4, 0]);
  assert.deepEqual(fifo(w, 1), [0x18]); // Low byte of -1000. The next command starts at Y.
  assert.deepEqual(read(w, 0x0b, 3), [0x43, 3, 0]);
  assert.deepEqual(fifo(w, 8), [0xf4, 0x41, 0x06, 0xbf, 0xf4, 0xc1, 0, 0]);
  assert.deepEqual(read(w, 0x0b, 3), [0x41, 0, 0]);
  w.advance(10_000);
  write(w, 0x28, 0);
  assert.deepEqual(fifo(w, 2), [0, 0]);
  assert.equal(w.state().unmodeled, 0);
});

test('full FIFO preserves oldest or newest samples according to mode and reports 512 entries', async () => {
  for (const mode of [1, 2]) {
    const w = await device({ x: 0.125 });
    write(w, 0x28, mode | 4, 8);
    write(w, 0x2d, 2);
    w.advance(1_280_000);
    w.send({ device: 'd', action: 'set', x: 1 });
    w.advance(1_280_000);
    assert.deepEqual(read(w, 0x0b, 3), [0x4f, 0, 2]);
    assert.deepEqual(fifo(w, 2), le16(mode === 1 ? 125 : 1000));
    assert.deepEqual(read(w, 0x0b, 3), [0x47, 255, 1]);
  }
});

test('triggered FIFO retains pre-trigger history and collects samples after activity', async () => {
  const w = await device({ z: 0 });
  write(w, 0x20, 100, 0, 2); // Two consecutive samples above 100 LSB.
  write(w, 0x27, 1, 3, 3);  // Absolute activity, triggered FIFO, three history entries.
  write(w, 0x2d, 2);
  w.advance(100_000);
  assert.deepEqual(read(w, 0x0c, 2), [3, 0]);
  w.send({ device: 'd', action: 'set', x: 1 });
  w.advance(10_000);
  assert.deepEqual(read(w, 0x0c, 2), [3, 0]);
  w.advance(20_000);
  assert.deepEqual(read(w, 0x0c, 2), [9, 0]);
  assert.deepEqual(fifo(w, 6), [0xe8, 3, 0, 0x40, 0, 0x80]);
});

test('unsupported instructions and SPI modes reject the whole frame and emit one diagnostic', async () => {
  const w = await device();
  for (const mode of [1, 2, 3]) {
    assert.deepEqual(w.txn([0x0a, 0x2d, 2], mode), [255, 255, 255]);
  }
  assert.deepEqual(w.txn([0x13, 0x0a, 0x2d, 2]), [255, 255, 255, 255]);
  assert.deepEqual(read(w, 0x2d), [0]);
  assert.deepEqual(read(w, 0xff, 2), [0, 0]); // No folding back to DEVID_AD.
  assert.equal(w.state().unmodeled, 6);
  assert.equal(w.events.filter((e) => e.kind === 'unmodeled').length, 6);
  assert.deepEqual(read(w, 0), [0xad]);
});

test('GPIO mode 0 clocks both headers, coherent data bursts, mapped interrupts and FIFO', async () => {
  let us = 0;
  const port = new McuPort({
    engine: 'fixture', caps: ['gpio-in', 'gpio-out', 'spi', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => us, input() {}, spiIndex: () => 0 }, buses: { spi: 1 },
  });
  port.powered = true;
  const circuit = await loadCircuit({ devices: [{ id: 'd', type: 'adxl362', pins: { ...pins, int1: 'A', int2: 'B' } }] });
  const w = createWorld({ circuit, port });
  const drive = (pin, level) => port.driver(pin, level, null);
  const transfer = (value) => {
    let result = 0, driven = true;
    for (let bit = 7; bit >= 0; bit--) {
      drive('M', (value >> bit) & 1);
      drive('S', 1);
      const level = port.level('I');
      driven &&= level === 0 || level === 1;
      result = (result << 1) | (level === 1 ? 1 : 0);
      drive('S', 0);
    }
    return driven ? result : null;
  };
  const transaction = (...bytes) => {
    drive('C', 0);
    const result = bytes.map(transfer);
    drive('C', 1);
    return result;
  };
  drive('S', 0); drive('C', 1);
  assert.deepEqual(transaction(0x0b, 0, 0, 0, 0), [null, null, 0xad, 0x1d, 0xf2]);
  assert.deepEqual(transaction(0x0a, 0x28, 1, 3, 1, 0x81), Array(6).fill(null));
  transaction(0x0a, 0x2d, 2);
  us = 10_000; port.fireDue();
  assert.deepEqual([port.level('A'), port.level('B')], [1, 0]);
  drive('C', 0);
  [0x0b, 0x12].forEach(transfer);
  assert.equal(transfer(0), 0xe8); // Low byte of +1000.
  w.send({ device: 'd', action: 'set', z: -1 }); w.pump();
  us = 20_000; port.fireDue();
  assert.equal(transfer(0), 0x03); // High byte still belongs to +1000.
  drive('C', 1);
  assert.deepEqual(transaction(0x0b, 0x12, 0, 0), [null, null, 0x18, 0xfc]);
  assert.deepEqual([port.level('A'), port.level('B')], [0, 1]);
  transaction(0x0d); // Prefetch of the next byte must leave the FIFO untouched.
  assert.deepEqual(transaction(0x0b, 0x0c, 0), [null, null, 6]);
  assert.deepEqual(transaction(0x0d, 0, 0, 0, 0, 0, 0), [null, 0, 0, 0, 0x40, 0xe8, 0x83]);
  assert.equal(w.report().d.state.unmodeled, 0);
});

test('Uno runs ADXL362@1.5.0 and reads signed XYZT before and after a live stimulus',
  { skip: process.env.ITERB_E2E !== '1' }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {};
    let output = '', sent = false;
    const r = await simulate(ctx, {
      sketch: fileURLToPath(new URL('./sketches/w2m_adxl362/', import.meta.url)),
      fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['ADXL362@1.5.0'],
      circuit: { devices: [{ id: 'acc', type: 'adxl362', pins: BOARDS.uno.spi }] },
      duration: '8s', until: 'W2M done', control,
      onSerial(chunk) {
        output += chunk;
        if (!sent && /ready1\r?\n/.test(output)) {
          control.send({ device: 'acc', action: 'set', x: 0.75, y: -1.25, z: 0.5, temperature: 32.5 });
          sent = true;
        }
      },
    });
    assert.equal(sent, true, r.serial);
    assert.equal(r.stoppedBy, 'until', r.serial);
    const lines = r.serial.split(/\r?\n/);
    assert.deepEqual(numbers(lines, 'id'), [0xad, 0x1d, 0xf2]);
    for (const [tag, expected] of [['v1', [0, 0, 1000, 385]], ['v2', [750, -1250, 500, 500]]]) {
      const actual = numbers(lines, tag);
      assert.equal(actual.length, 4, r.serial);
      expected.forEach((value, i) => assert.ok(Math.abs(actual[i] - value) <= 1, r.serial));
    }
    const { level, state } = r.devices.acc;
    assert.equal(level, 'device');
    assert.equal(state.unmodeled, 0);
    assert.ok(state.measuring && state.measurements >= 2 && state.reads >= 19 && state.writes >= 2);
  });
