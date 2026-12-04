/**
 * [INPUT]: AM2320 device, manual-clock circuit world, public simulate API and w2m_am2320 sketch.
 * [OUTPUT]: Offline catalog and wire protocol tests, plus a gated Adafruit library UNO test.
 * [POS]: Aosong Digital Temperature and Humidity Sensor AM2320 Product Manual (2014 English edition,
 *        §8.2, Table 8, Schedule 1) and AM2322 Product Manual V1.0 (§5.4, Schedule 1).
 * [PROTOCOL]: Register only missing definitions for this suite. Update this header and check AGENTS.md.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import am2320, { am2320 as namedDefinition } from '../../src/sim/devices/input/am2320.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { BOARDS, numbers } from './described-firmware.mjs';
import { one } from './described-harness.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(am2320.type)) {
    DEVICE_TYPES.set(am2320.type, am2320);
    temporarilyRegistered.push(am2320.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const addr = 0x5c;
const initial = { temperature: 25, humidity: 50, awake: false, wakeups: 0, reads: 0, writes: 0, unmodeled: 0 };
const unoDevice = { id: 'th', type: 'am2320', pins: BOARDS.uno.i2c };

async function wake(params) {
  const w = await one('am2320', params);
  assert.equal(w.write(addr, []), false);
  assert.equal(w.state().awake, true);
  return w;
}

test('am2320 catalog, fixed address, set validation and world state types', async () => {
  const def = DEVICE_TYPES.get('am2320');
  assert.equal(def, namedDefinition);
  assert.equal(def, am2320);
  assert.deepEqual(def.chips, ['AM2320', 'AM2320B', 'AM2321', 'AM2322']);
  assert.equal(def.chipsBy, undefined);
  assert.deepEqual(def.needs, ['i2c']);
  assert.deepEqual(def.pins, ['sda', 'scl']);
  assert.deepEqual(def.actions, ['set']);
  for (const action of def.actions.filter((a) => a !== 'set')) assert.equal(typeof def.validate?.[action], 'function');
  assert.deepEqual(Object.keys(def.setParams).sort(), ['humidity', 'temperature']);
  for (const [key, unit] of [['temperature', '°C'], ['humidity', '%RH']]) {
    const spec = def.setParams[key];
    assert.ok(spec.description.trim());
    assert.equal(spec.unit, unit);
    assert.equal(spec, def.params[key]);
  }
  const w = await one('am2320', { address: '0x5C' }); // loadCircuit + createWorld
  const state = w.state();
  assert.deepEqual(state, initial);
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  assert.deepEqual(def.observations.map((o) => o.path).sort(), Object.keys(state).sort());
  for (const { path, type } of def.observations) assert.equal(typeof state[path], type);
  await assert.rejects(loadCircuit({ devices: [{ ...unoDevice, address: 0x5d }] }), { code: 'SIM_CIRCUIT_INVALID' });
  for (const bad of [{ humidity: 101 }, { temperature: -41 }, { temperature: '25' }]) {
    assert.throws(() => w.send({ device: 'd', action: 'set', ...bad }), { code: 'SIM_CIRCUIT_INVALID' });
  }
  assert.deepEqual(w.state(), initial);
});

test('only an addressed write wakes the sensor, and each probe refreshes the 3 s inactivity timeout', async () => {
  const w = await one('am2320');
  assert.equal(w.write(0x5d, [3, 0, 4]), false);
  assert.equal(w.read(addr, 1), null);
  assert.deepEqual(w.state(), initial);
  assert.equal(w.write(addr, [3, 0, 4]), false);
  w.advance(2_999_999);
  assert.equal(w.write(addr, []), true);
  w.advance(2_999_999);
  assert.equal(w.write(addr, [0]), true);
  w.advance(2_999_999);
  assert.equal(w.state().awake, true);
  w.advance(1);
  assert.deepEqual(w.state(), { ...initial, wakeups: 1 });
  assert.equal(w.write(addr, []), false);
  assert.equal(w.state().wakeups, 2);
});

test('0x03 snapshots the scene, encodes sign-magnitude and returns Modbus CRC low byte first', async () => {
  const w = await wake();
  assert.equal(w.write(addr, [3, 0, 4]), true);
  w.send({ device: 'd', action: 'set', temperature: -12.5, humidity: 34.2 });
  assert.deepEqual(w.read(addr, 8), [3, 4, 1, 0xf4, 0, 0xfa, 0x31, 0xa5]); // AM2320 §8.2.3 example
  assert.deepEqual(w.readReg(addr, [3, 0, 4], 9), [3, 4, 1, 0x56, 0x80, 0x7d, 0xb1, 0xe5, 0xff]);
  assert.deepEqual(w.readReg(addr, [3, 2, 2], 6), [3, 2, 0x80, 0x7d, 0x00, 0x41]);
  w.send({ device: 'd', action: 'set', temperature: -39.96, humidity: 100 });
  assert.deepEqual(w.readReg(addr, [3, 0, 4], 6), [3, 4, 3, 0xe8, 0x81, 0x90]);
  w.send({ device: 'd', action: 'set', humidity: 0 });
  assert.deepEqual(w.readReg(addr, [3, 0, 4], 6), [3, 4, 0, 0, 0x81, 0x90]);
  w.send({ device: 'd', action: 'set', temperature: 80 });
  assert.deepEqual(w.readReg(addr, [3, 0, 4], 6), [3, 4, 0, 0, 3, 0x20]);
  assert.equal(w.state().reads, 6);
  assert.equal(w.state().unmodeled, 0);
});

test('register windows expose model, version, ID, status and reserved bytes', async () => {
  const w = await wake();
  assert.deepEqual(w.readReg(addr, [3, 4, 4], 6), [3, 4, 0, 0, 0, 0]);
  assert.deepEqual(w.readReg(addr, [3, 8, 10], 12), [3, 10, 2, 0x32, 1, 1, 2, 3, 4, 0, 0, 0]);
  assert.deepEqual(w.readReg(addr, [3, 0x1f, 1], 5), [3, 1, 0, 0x80, 0x50]);
});

test('0x10 validates whole frames before updating status and both user registers', async () => {
  const w = await wake();
  assert.deepEqual(w.readReg(addr, [0x10, 0x0f, 1, 1, 0xf4, 0xb7], 5), [0x10, 0x0f, 1, 0xb4, 0x35]);
  assert.deepEqual(w.readReg(addr, [0x10, 0x10, 2, 1, 2, 0xc0, 0x92], 5), [0x10, 0x10, 2, 0xfc, 0x04]);
  assert.equal(w.write(addr, [0x10, 0x12, 2, 0xaf, 0x73, 0x7d, 0x6e]), true);
  for (const [request, error] of [
    [[0x10, 0x10, 2, 1, 2, 0x92, 0xc0], 0x83], // reversed CRC
    [[0x10, 0x10, 2, 1], 0x82],                  // truncated
    [[0x10, 0x13, 2, 1, 2, 0xc0, 0xd6], 0x84], // crosses writable range
    [[0x10, 0x0f, 2, 0, 1, 0x86, 0xd7], 0x84], // status must be written alone
    [[0x10, 3, 1, 0x99, 0x35, 0x1e], 0x84],    // read-only temperature
  ]) assert.deepEqual(w.readReg(addr, request, 1), [error]);
  assert.deepEqual(w.readReg(addr, [3, 0x0f, 5], 7), [3, 5, 1, 1, 2, 0xaf, 0x73]);
  assert.equal(w.state().writes, 3);
  assert.equal(w.state().unmodeled, 0);
});

test('malformed reads, wrong I2C direction and unknown functions cannot replay a stale reply', async () => {
  const w = await wake();
  assert.equal(w.read(addr, 1), null); // read mode without a prior command
  for (const frame of [[3, 0], [3, 0, 0], [3, 0, 11], [3, 0x1f, 2], [3, 0, 2, 0]]) {
    assert.deepEqual(w.readReg(addr, frame, 1), [0x81]);
  }
  assert.equal(w.write(addr, [3, 0, 4]), true);
  assert.deepEqual(w.readReg(addr, [0x55, 1, 2], 1), [0x80]);
  assert.equal(w.state().unmodeled, 2);
  const issues = w.events.filter((e) => e.kind === 'unmodeled');
  assert.equal(issues.length, 2);
  assert.deepEqual(issues[1].data.bytes, [0x55, 1, 2]);
});

test('sleep discards a pending response, and power cycling resets the register bank and wake timer', async () => {
  const w = await wake({ temperature: 18.5 });
  w.write(addr, [0x10, 0x10, 2, 1, 2, 0xc0, 0x92]);
  w.advance(3_000_000);
  assert.equal(w.read(addr, 1), null);
  assert.equal(w.write(addr, []), false);
  assert.equal(w.read(addr, 1), null);
  assert.deepEqual(w.readReg(addr, [3, 0x10, 2], 4), [3, 2, 1, 2]);
  w.write(addr, [3, 2, 2]);
  w.send({ device: 'd', power: false });
  assert.equal(w.state().awake, false);
  assert.equal(w.write(addr, []), false);
  w.advance(2_000_000);
  w.send({ device: 'd', power: true });
  assert.equal(w.write(addr, []), false);
  w.advance(1_000_000);
  assert.equal(w.state().awake, true);
  assert.equal(w.read(addr, 1), null);
  assert.deepEqual(w.readReg(addr, [3, 0x0f, 5], 7), [3, 5, 0, 0, 0, 0, 0]);
  assert.deepEqual(w.readReg(addr, [3, 2, 2], 4), [3, 2, 0, 185]);
  assert.equal(w.state().wakeups, 3);
});

test('UNO reads both environments through Adafruit AM2320 1.2.5', { skip: process.env.ITERB_E2E !== '1' }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {};
  let serial = '', sent = false;
  const r = await simulate(ctx, {
    fqbn: BOARDS.uno.fqbn, platformVersion: BOARDS.uno.platformVersion,
    sketch: fileURLToPath(new URL('./sketches/w2m_am2320/', import.meta.url)),
    lockedLibraries: ['Adafruit AM2320 sensor library@1.2.5', 'Adafruit Unified Sensor@1.1.15', 'Adafruit BusIO@1.17.4'],
    duration: '6s', until: 'W2M done', control,
    circuit: { devices: [{ ...unoDevice, temperature: 23.4, humidity: 61.8 }] },
    onSerial(chunk) {
      serial += chunk;
      if (!sent && /ready1\r?\n/.test(serial)) {
        sent = true;
        control.send({ device: 'th', action: 'set', temperature: -12.5, humidity: 34.2 });
      }
    },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.equal(sent, true, r.serial);
  for (const [tag, t, h] of [['v1', 23.4, 61.8], ['v2', -12.5, 34.2]]) {
    const [temperature, humidity] = numbers(r.serial.split(/\r?\n/), tag);
    assert.ok(Math.abs(temperature - t) <= 0.1, r.serial);
    assert.ok(Math.abs(humidity - h) <= 0.1, r.serial);
  }
  assert.equal(r.devices.th.level, 'device');
  assert.ok(r.devices.th.state.wakeups >= 1);
  assert.equal(r.devices.th.state.unmodeled, 0);
});
