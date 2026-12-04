/**
 * [INPUT]: CCS811 device, manual-clock circuit/world and official Adafruit Uno sketch.
 * [OUTPUT]: Catalog, mailbox, timing, pin, power and live-stimulus acceptance tests.
 * [POS]: ams “CCS811 Ultra-Low Power Digital Gas Sensor for Monitoring Indoor Air Quality”,
 * DS000459 v1-06, “I²C Interface”, “Application Register Overview” and “Bootloader
 * Register Overview”. NTC and five-byte THRESHOLDS also exercise the v1-02 register map.
 * [PROTOCOL]: Register only for this suite. ITERB_E2E=1 enables the pinned Uno build.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import defaultDevice, { ccs811 } from '../../src/sim/devices/described/ccs811.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { one } from './described-harness.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(ccs811.type)) {
    DEVICE_TYPES.set(ccs811.type, ccs811);
    temporarilyRegistered.push(ccs811.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const addr = 0x5a;
const swReset = [0xff, 0x11, 0xe5, 0x72, 0x8a];
const pins = { sda: 'A4', scl: 'A5', wake: 'D4', int: 'D2' };

test('catalog matches the circuit parameters, set contract and serialized world state', async () => {
  const d = DEVICE_TYPES.get('ccs811');
  assert.equal(d, ccs811);
  assert.equal(d, defaultDevice);
  assert.deepEqual(d.chips, ['CCS811', 'CCS811B']);
  assert.equal(d.chipsBy, undefined);
  assert.deepEqual(d.needs, ['i2c']);
  assert.deepEqual(d.pins, ['sda', 'scl']);
  assert.deepEqual(d.optionalPins, ['wake', 'rst', 'int']);
  assert.deepEqual(d.actions, ['set']);
  for (const action of d.actions.filter((a) => a !== 'set')) assert.equal(typeof d.validate?.[action], 'function');
  assert.deepEqual(Object.keys(d.setParams).sort(), ['eco2', 'tvoc']);
  for (const [key, unit] of [['eco2', 'ppm'], ['tvoc', 'ppb']]) {
    assert.equal(d.setParams[key].unit, unit);
    assert.ok(d.setParams[key].description.trim());
  }
  const w = await one('ccs811');
  const state = w.state();
  assert.deepEqual(state, { eco2: 400, tvoc: 0, appMode: false, driveMode: 0, status: 0x10,
    errorId: 0, dataReady: false, envHumidity: 50, envTemperature: 25, baseline: 0,
    measurements: 0, reads: 0, writes: 0, unmodeled: 0 });
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  assert.deepEqual(d.observations.map((o) => o.path).sort(), Object.keys(state).sort());
  for (const { path, type } of d.observations) assert.equal(typeof state[path], type, path);
  for (const address of [0x59, 0x5c]) await assert.rejects(one('ccs811', { address }), /address/);
  for (const bad of [{ eco2: 399 }, { eco2: 8193 }, { tvoc: -1 }, { tvoc: 1188 }])
    assert.throws(() => w.send({ device: 'd', action: 'set', ...bad }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('both addresses, boot identity, payload-free APP_START and fixed mailbox boundaries', async () => {
  for (const a of [addr, 0x5b]) {
    const w = await one('ccs811', { address: '0x' + a.toString(16) });
    assert.equal(w.write(a ^ 1, []), false);
    assert.equal(w.write(a, []), true);
    for (const [reg, bytes] of [[0, [0x10]], [0x20, [0x81, 0]], [0x21, [0x12]],
      [0x23, [0x10, 0]], [0x24, [0x20, 0]], [0xe0, [0]]]) {
      assert.deepEqual(w.readReg(a, reg, bytes.length), bytes);
    }
    w.write(a, [0xf4]);
    assert.deepEqual(w.readReg(a, 0, 1), [0x90]);
    assert.deepEqual(w.readReg(a, 1, 1), [0]);
    assert.deepEqual(w.readReg(a, 0x11, 2), [0, 0]);
    w.write(a, [0x11, 0x12, 0x34]);
    w.write(a, [0x11]); // Pointer survives STOP as well as a repeated START.
    assert.deepEqual(w.read(a, 3), [0x12, 0x34, 0]);
    w.write(a, [0x05, 0x61, 0x01, 0x20, 0x10]);
    assert.equal(w.state().envHumidity, 0x6101 / 512);
    assert.equal(w.state().envTemperature, 0x2010 / 512 - 25);
    w.write(a, [0x10, 0x05, 0xdc, 0x09, 0xc4]);
    w.write(a, [0x10, 0x04, 0, 0x08, 0, 25]);
    const ntc = w.readReg(a, 0x06, 4);
    assert.ok((ntc[0] | ntc[1]) > 0 && (ntc[2] | ntc[3]) > 0);
    assert.deepEqual(w.readReg(a, 0x06, 4), ntc);
    assert.equal(w.state().unmodeled, 0);
  }
});

test('all drive periods, mode changes, latched result and partial-read acknowledgement', async () => {
  const w = await one('ccs811');
  w.write(addr, [0xf4]);
  for (const [mode, period] of [[1, 1e6], [2, 10e6], [3, 60e6], [4, 250000]]) {
    const before = w.state().measurements;
    w.write(addr, [1, mode << 4]);
    w.advance(period - 1);
    assert.equal(w.state().measurements, before);
    w.write(addr, [1, (mode << 4) | 12]); // Changing only interrupt bits preserves the deadline.
    w.advance(1);
    assert.equal(w.state().measurements, before + 1);
    assert.deepEqual(w.readReg(addr, 0, 1), [0x98]);
    assert.deepEqual(w.readReg(addr, 2, 0), []);
    assert.equal(w.state().dataReady, true);
    assert.deepEqual(w.readReg(addr, 2, 1), [0x01]);
    assert.equal(w.state().status, 0x90);
  }
  w.advance(250000);
  w.send({ device: 'd', action: 'set', eco2: 8192, tvoc: 1187 });
  const raw = w.readReg(addr, 3, 2);
  assert.deepEqual(w.readReg(addr, 2, 8), [1, 0x90, 0, 0, 0x98, 0, ...raw]);
  w.advance(250000);
  assert.deepEqual(w.readReg(addr, 2, 8), [0x20, 0, 4, 0xa3, 0x98, 0, ...raw]);
  w.write(addr, [1, 0]);
  const count = w.state().measurements;
  w.advance(61e6);
  assert.equal(w.state().measurements, count);
  assert.equal(w.state().unmodeled, 0);
});

test('wrong firmware mode, mailbox direction, invalid register, drive mode and malformed writes', async () => {
  const w = await one('ccs811');
  w.write(addr, [1, 0x40]); // Application configuration in boot mode
  w.write(addr, [0xf4, 1]);
  assert.equal(w.state().appMode, false);
  assert.deepEqual(w.readReg(addr, 0, 1), [0x11]);
  assert.deepEqual(w.readReg(addr, 0xe0, 1), [1]);
  w.write(addr, [0xf4]);
  w.write(addr, [0xf4]); // Boot command in application mode
  w.write(addr, [1, 0x50]);
  w.write(addr, [0x20, 0]); // Read-only
  w.write(addr, [0xa7, 0]);
  w.write(addr, [0xa8]); // Unknown command with no payload and STOP
  assert.deepEqual(w.readReg(addr, 0xa7, 3), [0, 0, 0]);
  w.readReg(addr, 5, 1); // Write-only
  w.write(addr, [5, 0, 1, 2]);
  w.write(addr, [0x11, 0x12]);
  w.write(addr, [0xff, 0x11, 0xe5, 0x72, 0]);
  w.write(addr, [...swReset, 0]);
  assert.deepEqual(w.readReg(addr, 0, 1), [0x91]);
  assert.deepEqual(w.readReg(addr, 0xe0, 1), [7]);
  assert.deepEqual(w.readReg(addr, 0xe0, 1), [0]);
  assert.equal(w.state().driveMode, 0);
  assert.equal(w.state().baseline, 0);
  assert.equal(w.state().envHumidity, 50);
  assert.equal(w.state().status, 0x90);
  assert.equal(w.state().unmodeled, 13);
});

test('software reset and power cycling discard volatile registers and cancel pending samples', async () => {
  const w = await one('ccs811', { eco2: 650 });
  for (const cycle of [false, true]) {
    w.write(addr, [0xf4]);
    w.write(addr, [1, 0x48]);
    w.write(addr, [0x11, 0xab, 0xcd]);
    w.write(addr, [5, 0, 0, 0, 0]);
    w.advance(250000);
    const count = w.state().measurements;
    assert.equal(w.state().dataReady, true);
    if (cycle) {
      w.send({ device: 'd', power: false });
      assert.equal(w.write(addr, []), false);
      w.advance(1000000);
      w.send({ device: 'd', power: true });
    } else w.write(addr, swReset);
    w.advance(1000000);
    assert.deepEqual(w.readReg(addr, 0, 1), [0x10]);
    const s = w.state();
    assert.equal(s.measurements, count);
    assert.equal(s.driveMode, 0);
    assert.equal(s.dataReady, false);
    assert.equal(s.baseline, 0);
    assert.equal(s.envTemperature, 25);
    assert.equal(s.envHumidity, 50);
    assert.equal(s.eco2, 650);
    assert.equal(s.unmodeled, 0);
  }
});

test('nWAKE gates both address directions, nINT is open drain and nRESET returns to boot', async () => {
  let now = 0;
  const port = new McuPort({ engine: 'fake', caps: ['gpio-in', 'gpio-out', 'i2c', 'edges'],
    resolve: (name) => name, buses: { i2c: 1 }, hw: { nowUs: () => now, input() {}, i2cIndex: () => 0 } });
  port.powered = true;
  const circuit = await loadCircuit({ devices: [{ id: 'aq', type: 'ccs811', pins: { ...pins, rst: 'D3' } }] });
  const w = createWorld({ circuit, port, onEvent() {} });
  const bus = port.i2c[0];
  const connect = (write) => { bus.start(); return bus.connect(addr, write); };
  const write = (...bytes) => {
    assert.equal(connect(true), true);
    for (const b of bytes) assert.ok(bus.write(b));
    bus.stop();
  };
  port.driver('D3', 1, null);
  port.driver('D4', 1, null);
  assert.equal(connect(true), false);
  assert.equal(connect(false), false);
  port.driver('D4', 0, null);
  write(0xf4);
  write(1, 0x48);
  port.driver('D4', 1, null);
  now = 250000;
  port.fireDue();
  assert.equal(port.level('D2'), 0, 'sampling continues while I2C sleeps');
  assert.equal(connect(false), false);
  port.driver('D4', 0, null);
  write(2);
  assert.equal(connect(false), true);
  assert.equal(port.level('D2'), 0);
  bus.read(false);
  assert.equal(port.level('D2'), null);
  bus.stop();
  now += 250000;
  port.fireDue();
  assert.equal(port.level('D2'), 0);
  port.driver('D3', 0, null);
  assert.equal(port.level('D2'), null);
  assert.equal(connect(true), false);
  port.driver('D3', 1, null);
  write(0);
  assert.equal(connect(false), true);
  assert.equal(bus.read(false), 0x10);
  bus.stop();
  assert.equal(w.report().aq.state.unmodeled, 0);
});

test('Uno runs Adafruit CCS811 1.1.3 with live gas stimulus and environmental compensation input',
  { skip: process.env.ITERB_E2E !== '1' }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {};
    let serial = '', sent = false;
    const r = await simulate(ctx, {
      sketch: fileURLToPath(new URL('./sketches/w2m_ccs811/', import.meta.url)),
      fqbn: 'arduino:avr:uno', platformVersion: '1.8.8',
      lockedLibraries: ['Adafruit CCS811 Library@1.1.3', 'Adafruit BusIO@1.17.4'],
      circuit: { devices: [{ id: 'aq', type: 'ccs811', pins }] },
      duration: '3s', until: 'W2M done', control,
      onSerial(chunk) {
        serial += chunk;
        if (!sent && /ready1\r?\n/.test(serial)) {
          sent = true;
          control.send({ device: 'aq', action: 'set', eco2: 1450, tvoc: 235 });
        }
      },
    });
    assert.equal(r.stoppedBy, 'until', r.serial);
    assert.ok(sent);
    assert.match(r.serial, /^v1 400 0\r?$/m);
    assert.match(r.serial, /^v2 1450 235\r?$/m);
    assert.equal(r.serial.match(/^int 0 1\r?$/gm)?.length, 2);
    assert.equal(r.devices.aq.level, 'device');
    const s = r.devices.aq.state;
    assert.equal(s.envHumidity, 55);
    assert.equal(s.envTemperature, 24.5);
    assert.ok(s.reads >= 2 && s.writes >= 4 && s.measurements >= 2);
    assert.equal(s.unmodeled, 0);
  });
