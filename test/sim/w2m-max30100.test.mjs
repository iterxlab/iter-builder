/**
 * [INPUT] MAX30100 definition, simulated I²C bus/clock and MAX30100lib 1.2.1 Uno sketch.
 * [OUTPUT] Offline catalog and wire protocol assertions, plus a gated firmware integration test.
 * [POS] test/sim regression suite for the hand-written MAX30100 model.
 * [PROTOCOL] Maxim Integrated, "MAX30100 Pulse Oximeter and Heart-Rate Sensor IC for Wearable Health",
 * 19-7065 Rev 0 (9/14), Register Map, Interrupt Status/Enable, FIFO, Mode/SpO2/LED Configuration,
 * Temperature Data (pp. 10–18), Hardware Interrupt (p. 20).
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import defaultDefinition, { max30100 } from '../../src/sim/devices/described/max30100.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { be16, one } from './described-harness.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(max30100.type)) {
    DEVICE_TYPES.set(max30100.type, max30100);
    temporarilyRegistered.push(max30100.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const device = { id: 'ox', type: 'max30100', pins: { sda: 'A4', scl: 'A5', int: 'D2' } };
const address = 0x57;
async function fixture(params) {
  const w = await one('max30100', params);
  return {
    ...w,
    read: (reg, n = 1) => w.readReg(address, reg, n),
    continueRead: (n) => w.read(address, n),
    write: (reg, ...bytes) => assert.equal(w.write(address, [reg, ...bytes]), true),
    action: (action, args) => w.send({ device: 'd', action, ...args }),
    power: (on) => w.send({ device: 'd', power: on }),
  };
}

test('catalog, JSON state and stimulus validation agree with the circuit contract', async () => {
  const def = DEVICE_TYPES.get('max30100');
  assert.equal(def, max30100);
  assert.equal(defaultDefinition, def);
  assert.deepEqual(def.chips, ['MAX30100']);
  assert.equal(def.chipsBy, undefined);
  assert.deepEqual(def.needs, ['i2c']);
  assert.deepEqual(def.pins, ['sda', 'scl']);
  assert.deepEqual(def.optionalPins, ['int']);
  assert.deepEqual(def.actions, ['set', 'push']);
  for (const name of def.actions.filter((a) => a !== 'set')) assert.equal(typeof def.validate[name], 'function');
  assert.deepEqual(Object.keys(def.setParams).sort(), ['ir', 'red', 'temperature']);
  for (const [name, spec] of Object.entries(def.setParams)) {
    assert.ok(spec.description.length > 0);
    assert.equal(spec.unit, name === 'temperature' ? '°C' : 'counts');
  }
  const w = await fixture(); // one() constructs the world through loadCircuit and createWorld.
  const state = w.state();
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  assert.deepEqual(Object.keys(state).sort(), def.observations.map((o) => o.path).sort());
  for (const { path, type } of def.observations) {
    assert.equal(Array.isArray(state[path]) ? 'array' : typeof state[path], type, path);
  }
  const circuitWith = (stimulus) => loadCircuit({ devices: [device], stimuli: [{ device: 'ox', ...stimulus }] });
  await circuitWith({ action: 'set', ir: 0, red: 65535, temperature: -40 });
  await circuitWith({ action: 'push', samples: [{ ir: 65535, red: 0 }] });
  for (const samples of [undefined, {}, [null], [{ red: 3 }], [{ ir: '12', red: 0 }], [{ ir: 1, red: -1 }],
    [{ ir: 0, red: 65536 }], [{ ir: 0.1, red: 0 }], [{ ir: 1, red: 2, green: 3 }]]) {
    await assert.rejects(circuitWith({ action: 'push', samples }), { code: 'SIM_CIRCUIT_INVALID' });
  }
  for (const args of [{ ir: -1 }, { red: 1.5 }, { temperature: 85.1 }]) {
    await assert.rejects(circuitWith({ action: 'set', ...args }), { code: 'SIM_CIRCUIT_INVALID' });
  }
});

test('power-up register image, fixed address, writable masks, reserved accesses and software reset', async () => {
  const w = await fixture();
  assert.equal(w.readReg(0x56, 0xff, 1), null);
  w.txn([0x86, 0x03], 1); // SPI traffic cannot reach this I²C endpoint.
  assert.deepEqual(w.read(0x00, 5), [1, 0, 0, 0, 0]);
  assert.deepEqual(w.read(0x00), [0]);
  assert.deepEqual(w.read(0x05, 4), [0, 0, 0, 0]);
  assert.deepEqual(w.read(0x06, 2), [0, 0]);
  assert.deepEqual(w.read(0x09), [0]);
  assert.deepEqual(w.read(0x16, 2), [0, 0]);
  assert.deepEqual(w.read(0xfe, 2), [5, 0x11]);
  w.write(0x01, 0xff, 0xf5, 0xf7, 0xf3);
  assert.deepEqual(w.read(0x01, 4), [0xf0, 5, 7, 3]);
  w.write(0x06, 0xb3, 0xff);
  assert.deepEqual(w.read(0x06, 2), [0x83, 0x5f]);
  for (const reg of [0x00, 0x05, 0x16, 0x17, 0xfe, 0xff]) w.write(reg, 0xaa);
  assert.deepEqual(w.read(0x16, 2), [0, 0]);
  assert.deepEqual(w.read(0xfe, 2), [5, 0x11]);
  assert.equal(w.state().unmodeled, 0);
  w.read(0x08);
  w.write(0x18, 0xff);
  w.write(0x06, 1); // The MAX30100 has only I²C. Mode 1 is a reserved operating mode.
  w.advance(100_000);
  assert.equal(w.state().produced, 0);
  assert.equal(w.state().unmodeled, 3);
  w.write(0x06, 0x40);
  assert.deepEqual(w.read(0, 5), [0, 0, 0, 0, 0]);
  assert.deepEqual(w.read(6, 2), [0, 0]);
  assert.deepEqual(w.read(0xfe, 2), [5, 0x11]);
});

test('a burst past PART_ID leaves the power-ready interrupt pending', async () => {
  const w = await fixture();
  const burst = w.read(0xfe, 4);
  assert.deepEqual(burst.slice(0, 2), [5, 0x11]);
  // The trailing data is unspecified. Neither byte addresses INT_STATUS.
  assert.deepEqual(w.read(0), [1]);
  assert.equal(w.state().unmodeled, 2);
});

test('the open-drain pin follows power ready, event enables and clear-on-read', async () => {
  let now = 0;
  const port = new McuPort({
    engine: 'fixture', caps: ['gpio-in', 'gpio-out', 'i2c', 'edges'], resolve: (p) => p, buses: { i2c: 1 },
    hw: { nowUs: () => now, input() {}, i2cIndex: () => 0 },
  });
  port.powered = true;
  createWorld({ port, circuit: await loadCircuit({ devices: [device] }) });
  const bus = port.i2c[0];
  const write = (...bytes) => {
    bus.start();
    assert.ok(bus.connect(address, true));
    for (const b of bytes) assert.ok(bus.write(b));
    bus.stop();
  };
  const read = (reg) => {
    write(reg);
    bus.start();
    assert.ok(bus.connect(address, false));
    const value = bus.read(false);
    bus.stop();
    return value;
  };
  assert.equal(port.level('D2'), 0);
  assert.equal(read(0), 1);
  assert.equal(port.level('D2'), 1);
  write(6, 3);
  now = 20_000;
  port.fireDue();
  assert.equal(port.level('D2'), 1);
  write(1, 0x20);
  assert.equal(port.level('D2'), 0);
  assert.equal(read(0), 0x30);
  assert.equal(port.level('D2'), 1);
  now += 20_000;
  port.fireDue();
  assert.equal(port.level('D2'), 0);
  read(5);
  assert.equal(port.level('D2'), 1);
  assert.equal(read(0), 0);
  port.driver('D2', 0, null);
  assert.equal(port.level('D2'), 0, 'released INT can be pulled low externally');
});

test('FIFO streams IR then red, commits on byte four, rewinds, and returns to live stimuli after push', async () => {
  const w = await fixture();
  w.action('push', { samples: [{ ir: 0xabcd, red: 0x1234 }, { ir: 0x9876, red: 0xfedc }] });
  w.write(6, 3, 0x07); // 100 Hz, 16 bits
  w.advance(9999);
  assert.equal(w.state().fifo.count, 0);
  w.advance(1);
  assert.deepEqual(w.read(5, 3), [0xab, 0xcd, 0x12]);
  assert.equal(w.state().interrupts.status, 0, 'FIFO read acknowledges the latched conversion and power-up flags');
  assert.equal(w.state().popped, 0);
  assert.equal(w.state().fifo.count, 1);
  w.action('set', { ir: 45123, red: 19876, temperature: 36.25 });
  w.advance(20_000);
  assert.deepEqual(w.read(5, 12), [0xab, 0xcd, 0x12, 0x34, 0x98, 0x76, 0xfe, 0xdc, ...be16(45123), ...be16(19876)]);
  assert.deepEqual(w.state().fifo, { writePointer: 3, readPointer: 3, overflow: 0, count: 0 });
  assert.equal(w.state().popped, 3);
  w.write(4, 2);
  assert.deepEqual(w.read(5, 4), [...be16(45123), ...be16(19876)]);
  w.write(6, 2);
  w.advance(10_000);
  assert.deepEqual(w.read(0), [0x20]);
  assert.deepEqual(w.read(5, 4), [...be16(45123), 0, 0]);
  assert.equal(w.state().temperature, 36.25);
  assert.equal(w.state().unmodeled, 0);
});

test('all sample rates, ADC resolutions, high-resolution override, raw injection and LED currents', async () => {
  for (const [code, hz] of [50, 100, 167, 200, 400, 600, 800, 1000].entries()) {
    const w = await fixture();
    w.write(6, 3, code << 2);
    assert.equal(w.state().sampleRate, hz);
    w.advance(999_999);
    assert.equal(w.state().produced, hz - 1);
    w.advance(1);
    assert.equal(w.state().produced, hz);
  }
  const w = await fixture({ ir: 0xffff, red: 0xfff7 });
  w.write(6, 3);
  for (const [config, low] of [[0, 0xf8], [1, 0xfc], [2, 0xfe], [3, 0xff], [0x40, 0xff]]) {
    w.write(7, config);
    w.advance(20_000);
    assert.deepEqual(w.read(5, 4), [0xff, low, 0xff, low & 0xf7]);
  }
  w.write(7, 0);
  w.action('push', { samples: [{ ir: 1, red: 65535 }] });
  w.advance(20_000);
  assert.deepEqual(w.read(5, 4), [0, 1, 0xff, 0xff]);
  const mA = [0, 4.4, 7.6, 11, 14.2, 17.4, 20.8, 24, 27.1, 30.6, 33.8, 37, 40.2, 43.6, 46.8, 50];
  for (let i = 0; i < 16; i++) {
    w.write(9, ((15 - i) << 4) | i);
    assert.deepEqual(w.state().ledCurrentMa, { ir: mA[i], red: mA[15 - i] });
  }
});

test('FIFO almost full at 15, full at 16, saturation, wrap and overflow clear on pop', async () => {
  const w = await fixture();
  w.read(0);
  w.action('push', { samples: Array.from({ length: 16 }, (_, i) => ({ ir: i, red: 255 - i })) });
  w.write(6, 3, 0x1c);
  w.advance(14_000);
  assert.deepEqual(w.read(0), [0x30]);
  w.advance(1000);
  assert.deepEqual(w.read(0), [0xb0]);
  w.advance(1000);
  assert.deepEqual(w.state().fifo, { writePointer: 0, readPointer: 0, overflow: 0, count: 16 });
  w.advance(30_000);
  assert.deepEqual(w.read(2, 3), [0, 15, 0]);
  assert.deepEqual(w.read(5, 3), [0, 0, 0]);
  assert.equal(w.state().fifo.overflow, 15);
  for (let i = 0; i < 16; i++) {
    assert.deepEqual(w.read(5, 4), [0, i, 0, 255 - i]);
    assert.equal(w.state().fifo.overflow, 0);
  }
  assert.deepEqual(w.state().fifo, { writePointer: 0, readPointer: 0, overflow: 0, count: 0 });
  assert.deepEqual(w.read(5, 4), [0, 0, 0, 0]);
  assert.equal(w.state().popped, 16);
  w.advance(1000);
  assert.deepEqual(w.read(5, 4), [...be16(32000), ...be16(28000)]);
});

test('a sample arriving during an empty read remains queued, and changing rate replaces the pending tick', async () => {
  const w = await fixture();
  w.write(6, 3, 0x03); // 50 Hz
  w.advance(10_000);
  w.write(7, 0x0f); // 200 Hz, due at 15 ms
  w.advance(4999);
  assert.deepEqual(w.read(5, 1), [0]);
  w.advance(1);
  assert.deepEqual(w.continueRead(3), [0, 0, 0]);
  assert.equal(w.state().fifo.count, 1);
  assert.deepEqual(w.continueRead(4), [...be16(32000), ...be16(28000)]);
  assert.equal(w.state().popped, 1);
  w.advance(5000);
  assert.equal(w.state().produced, 2, 'old 50 Hz timer was cancelled');
});

test('29 ms temperature conversion, negative fractional encoding and independent sampling clock', async () => {
  const w = await fixture({ temperature: -3.25 });
  w.read(0);
  w.write(6, 3, 4);
  w.advance(5000);
  w.write(6, 0x0b);
  w.advance(5000);
  assert.equal(w.state().produced, 1);
  w.advance(23_999);
  assert.deepEqual(w.read(0x16, 2), [0, 0]);
  assert.deepEqual(w.read(6), [0x0b]);
  w.advance(1);
  assert.deepEqual(w.read(6), [3]);
  assert.deepEqual(w.read(0), [0x70]);
  assert.deepEqual(w.read(0x16, 2), [0xfc, 12]);
  w.write(6, 0x0b);
  w.action('set', { temperature: 36.25 });
  w.advance(29_000);
  assert.deepEqual(w.read(0x16, 2), [36, 4]);
  assert.deepEqual(w.read(0), [0]);
});

test('shutdown retains FIFO and configuration, and reset and power cycling cancel pending work', async () => {
  const w = await fixture();
  w.action('set', { ir: 55555 });
  w.write(9, 0x7f);
  w.write(6, 3, 7);
  w.advance(10_000);
  w.write(6, 0x83);
  w.advance(50_000);
  assert.deepEqual(w.read(0), [0]);
  assert.equal(w.state().fifo.count, 1);
  assert.deepEqual(w.read(9), [0x7f]);
  w.write(6, 0x0b);
  w.advance(10_000);
  assert.equal(w.state().fifo.count, 2);
  w.write(6, 0x40);
  w.advance(30_000);
  assert.deepEqual(w.read(0x16, 2), [0, 0]);
  assert.deepEqual(w.read(0), [0]);
  assert.equal(w.state().fifo.count, 0);
  w.write(6, 0x0b);
  w.advance(1000);
  w.power(false);
  assert.equal(w.read(0xff), null);
  assert.equal(w.readReg(0x58, 0, 1), null);
  w.power(true);
  w.advance(50_000);
  assert.deepEqual(w.read(0, 5), [1, 0, 0, 0, 0]);
  assert.deepEqual(w.read(0x16, 2), [0, 0]);
  assert.deepEqual(w.read(6, 2), [0, 0]);
  assert.deepEqual(w.read(9), [0]);
  assert.deepEqual(w.read(0xfe, 2), [5, 0x11]);
  assert.equal(w.state().ir, 55555);
  assert.equal(w.state().produced, 2);
  assert.equal(w.state().unmodeled, 0);
});

test('Uno runs MAX30100lib 1.2.1 and reads the live optical and temperature stimulus', { skip: process.env.ITERB_E2E !== '1' }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {};
  let serial = '', sent = false;
  const r = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/w2m_max30100/', import.meta.url)),
    fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['MAX30100lib@1.2.1'],
    circuit: { devices: [device] }, duration: '3s', until: 'W2M done', control,
    onSerial(chunk) {
      serial += chunk;
      if (!sent && /ready1\r?\n/.test(serial)) {
        sent = true;
        control.send({ device: 'ox', action: 'set', ir: 45123, red: 19876, temperature: 36.25 });
        control.send({ console: 'g' });
      }
    },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.ok(sent, r.serial);
  assert.deepEqual(r.serial.trim().split(/\r?\n/), ['pid 17', 'v1 32000 28000', 'ready1', 'v2 45123 19876 36.25', 'W2M done']);
  assert.equal(r.devices.ox.level, 'device');
  const state = r.devices.ox.state;
  assert.equal(state.unmodeled, 0);
  assert.equal(state.sampleRate, 100);
  assert.deepEqual(state.ledCurrentMa, { ir: 24, red: 24 });
});
