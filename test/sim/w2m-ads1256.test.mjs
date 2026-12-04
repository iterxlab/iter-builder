/**
 * [INPUT]: ads1256, the SPI world/port fixtures and the Arduino ADS1256@1.6.0 library.
 * [OUTPUT]: Offline protocol and catalog contracts plus a gated UNO firmware test.
 * [POS]: Wave 2 ADS1256 model acceptance tests with test-local device registration.
 * [PROTOCOL]: TI "Very Low Noise, 24-Bit Analog-to-Digital Converter", SBAS288K,
 * Data Format, Synchronization, Calibration, Register Map and Command Definitions.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import defaultDef, { ads1256 } from '../../src/sim/devices/described/ads1256.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { oneSpi } from './described-harness.mjs';
import { numbers } from './described-firmware.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(ads1256.type)) {
    DEVICE_TYPES.set(ads1256.type, ads1256);
    temporarilyRegistered.push(ads1256.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const spi = { mosi: 'M', miso: 'I', sck: 'S', cs: 'C' };
const fixture = (params) => oneSpi('ads1256', params);
const read = (w, reg, n = 1) => w.txn([0x10 | reg, n - 1, ...Array(n).fill(0xff)], 1).slice(2);
const write = (w, reg, ...bytes) => w.txn([0x50 | reg, bytes.length - 1, ...bytes], 1);
const result = (w) => w.txn([1, 0, 0, 0], 1).slice(1);
const resetMap = [0x31, 0x01, 0x20, 0xf0, 0xe0, 0, 0, 0, 0x40, 0, 0];

test('catalog contracts, circuit parameter validation and JSON state', async () => {
  const d = DEVICE_TYPES.get('ads1256');
  assert.equal(defaultDef, ads1256);
  assert.deepEqual(d.chips, ['ADS1256', 'ADS1255']);
  assert.equal(d.chipsBy, undefined);
  assert.deepEqual(d.needs, ['spi', 'gpio-in', 'gpio-out']);
  assert.deepEqual(d.pins, ['mosi', 'sck', 'cs']);
  assert.deepEqual(d.optionalPins, ['miso', 'drdy', 'rst', 'sync']);
  assert.deepEqual(d.actions, ['set']);
  for (const action of d.actions.filter((a) => a !== 'set')) assert.equal(typeof d.validate?.[action], 'function');
  const channels = Array.from({ length: 8 }, (_, i) => `ain${i}`);
  assert.deepEqual(Object.keys(d.setParams), channels);
  for (const key of channels) {
    const spec = d.setParams[key];
    assert.deepEqual([spec.min, spec.max, spec.default, spec.unit], [-5, 5, 0, 'V']);
    assert.ok(spec.description);
  }
  assert.deepEqual([d.params.vref.min, d.params.vref.max, d.params.vref.default], [0.5, 5, 2.5]);
  // The shared fixture runs the device through loadCircuit and createWorld.
  const w = await fixture();
  const state = w.state();
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  assert.deepEqual(d.observations.map((o) => o.path).sort(), Object.keys(state).sort());
  for (const { path, type } of d.observations) assert.equal(typeof state[path], type, path);
  assert.equal(state.unmodeled, 0);
  const devices = [{ type: 'ads1256', id: 'd', pins: spi }];
  for (const args of [{ vref: 2 }, { ain7: 5.01 }, { ain0: '1' }]) {
    await assert.rejects(loadCircuit({ devices, stimuli: [{ device: 'd', action: 'set', ...args }] }), { code: 'SIM_CIRCUIT_INVALID' });
  }
});

test('reset map, read-only STATUS bits, bursts, ORDER and CS framing', async () => {
  const w = await fixture();
  assert.deepEqual(read(w, 0, 11), resetMap);
  w.advance(100);
  assert.deepEqual(read(w, 0), [0x30]);
  write(w, 0, 0xf3);
  assert.deepEqual(read(w, 0), [0x32]);
  const calibration = [0xf0, 0x01, 0x0f, 0x03, 0xfe, 0xff];
  write(w, 5, ...calibration);
  assert.deepEqual(read(w, 5, 6), calibration);
  assert.deepEqual(w.txn([0x54, 0, 0xa2, 0x14, 0, 0, 0x11, 0, 0], 1).slice(5), [0xa2, 0xff, 0xff, 1]);
  write(w, 0, 0x08);
  assert.deepEqual(read(w, 4), [0x45], 'ORDER reverses bits within each output byte');
  w.txn([0x52, 0], 1); // CS rises before the value.
  assert.deepEqual(read(w, 2), [0x04]);
  w.txn([0x10], 1); // CS rises before the count.
  assert.deepEqual(read(w, 4), [0x45]);
  w.txn([0xfe], 1);
  assert.deepEqual(read(w, 0, 11), resetMap);
  assert.equal(w.state().unmodeled, 0);
});

test('all data rates, periodic DRDY pulse and first conversion settling', async () => {
  const w = await fixture();
  for (const [reg, sps] of [[0xf0, 30000], [0xe0, 15000], [0xd0, 7500], [0xc0, 3750],
    [0xb0, 2000], [0xa1, 1000], [0x92, 500], [0x82, 100], [0x72, 60], [0x63, 50],
    [0x53, 30], [0x43, 25], [0x33, 15], [0x23, 10], [0x13, 5], [0x03, 2.5]]) {
    write(w, 3, reg);
    assert.equal(w.state().drate, sps);
    const count = w.state().conversions;
    const period = 1e6 / sps;
    const first = Math.max(100, period);
    w.advance(first - 0.1);
    assert.equal(w.state().drdy, true);
    assert.equal(w.state().conversions, count);
    w.advance(0.2);
    assert.equal(w.state().drdy, false);
    assert.equal(w.state().conversions, count + 1);
    w.advance(period - 1);
    assert.equal(w.state().drdy, true);
    w.advance(1);
    assert.equal(w.state().drdy, false);
    assert.equal(w.state().conversions, count + 2);
  }
});

test('signed single-ended and differential codes, all gains, AINCOM aliases and clipping', async () => {
  const w = await fixture({ vref: 2, ain0: 2, ain2: -1, ain3: 1 });
  for (const [mux, gainBits, bytes] of [
    [0x08, 0, [0x40, 0, 0]], [0xf0, 0, [0xc0, 0, 1]], [0x23, 2, [0x80, 0, 0]],
    [0x32, 2, [0x7f, 0xff, 0xff]], [0x89, 0, [0, 0, 0]],
  ]) {
    write(w, 1, mux, gainBits);
    w.advance(100);
    assert.deepEqual(result(w), bytes);
    assert.equal(w.state().drdy, true);
  }
  for (let bits = 0; bits < 8; bits++) {
    w.send({ device: 'd', action: 'set', [`ain${bits}`]: 0.03125 });
    write(w, 1, (bits << 4) | 15, bits);
    w.advance(100);
    assert.equal(w.state().pga, 2 ** Math.min(bits, 6));
    assert.equal(w.state().lastRaw, 65536 * 2 ** Math.min(bits, 6));
  }
  assert.equal(w.state().unmodeled, 0);
});

test('RDATAC streams current samples across CS frames, SDATAC restores command parsing', async () => {
  const w = await fixture({ ain0: 2.5 });
  w.advance(100);
  w.txn([0x03], 1);
  assert.equal(w.state().rdatac, true);
  assert.deepEqual(w.txn([0, 0, 0], 1), [0x40, 0, 0]);
  w.send({ device: 'd', action: 'set', ain0: -2.5 });
  w.advance(34);
  const response = w.txn([0xff, 0xff, 0xff, 0x0f, 0x11, 0, 0], 1);
  assert.deepEqual(response.slice(0, 3), [0xc0, 0, 1]);
  assert.equal(response[6], 1, 'RREG immediately after SDATAC under the same CS');
  assert.equal(w.state().rdatac, false);
  assert.deepEqual(read(w, 1), [1]);
  w.txn([0x03, 0xfe], 1);
  assert.equal(w.state().rdatac, false);
  assert.deepEqual(read(w, 0, 11), resetMap);
  assert.equal(w.state().unmodeled, 0);
});

test('five calibration commands, ACAL, SYNC, STANDBY and both WAKEUP opcodes', async () => {
  const w = await fixture();
  write(w, 3, 0xa1);
  for (const cmd of [0xf0, 0xf1, 0xf2, 0xf3, 0xf4]) {
    const count = w.state().conversions;
    w.txn([cmd], 1);
    w.send({ device: 'd', action: 'set', ain0: cmd - 0xf2 });
    w.advance(499);
    assert.equal(w.state().drdy, true);
    assert.equal(w.state().conversions, count);
    w.advance(1);
    assert.equal(w.state().drdy, false);
    assert.equal(w.state().lastRaw, Math.round((cmd - 0xf2) * 0x7fffff / 5));
  }
  write(w, 0, 6);
  w.advance(499);
  assert.equal(w.state().drdy, true);
  w.advance(1);
  assert.equal(w.state().drdy, false);
  for (const [cmd, wake] of [[0xfc, 0], [0xfd, 0xff]]) {
    w.txn([cmd], 1);
    const count = w.state().conversions;
    w.advance(10000);
    assert.equal(w.state().drdy, true);
    assert.equal(w.state().conversions, count);
    assert.equal(w.state().standby, cmd === 0xfd);
    w.txn([wake], 1);
    w.advance(999);
    assert.equal(w.state().drdy, true);
    w.advance(1);
    assert.equal(w.state().drdy, false);
    assert.equal(w.state().standby, false);
    assert.equal(w.state().conversions, count + 1);
  }
});

test('unsupported SPI modes, unknown commands, invalid register ranges and rates report diagnostics', async () => {
  const w = await fixture();
  for (const mode of [0, 2, 3]) assert.deepEqual(w.txn([0x51, 0, 0x78], mode), [255, 255, 255]);
  assert.deepEqual(read(w, 1), [1]);
  for (const cmd of [0x02, 0x1b, 0x5b, 0xf5]) w.txn([cmd], 1);
  w.txn([0x10, 11], 1);
  w.txn([0x5a, 1], 1);
  write(w, 3, 0);
  assert.deepEqual(read(w, 0, 11), resetMap);
  assert.equal(w.state().unmodeled, 10);
  assert.equal(w.events.filter((e) => e.kind === 'unmodeled' && e.data.reason).length, 10);
});

test('power cycling aborts old timers and restores registers while preserving analog inputs', async () => {
  const w = await fixture({ ain0: 1 });
  write(w, 1, 0x78, 4, 0x03);
  w.txn([0x03], 1);
  w.send({ device: 'd', power: false });
  assert.deepEqual(read(w, 0), [255]);
  w.advance(50000);
  assert.equal(w.state().conversions, 0);
  w.send({ device: 'd', power: true });
  assert.equal(w.state().rdatac, false);
  assert.deepEqual(read(w, 0, 11), resetMap);
  write(w, 3, 0x03);
  w.advance(399999);
  assert.equal(w.state().conversions, 0, 'timer from previous power epoch was canceled');
  w.advance(1);
  assert.equal(w.state().conversions, 1);
  assert.equal(w.state().lastRaw, 1677721);
});

test('GPIO SPI mode 1 shifts a coherent sample across a conversion, with DRDY, RESET and SYNC wired', async () => {
  let now = 0;
  const port = new McuPort({
    engine: 'fixture', caps: [...ads1256.needs, 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => now, input() {}, spiIndex: () => undefined }, buses: { spi: 0 },
  });
  port.powered = true;
  const pins = { ...spi, drdy: 'D', rst: 'R', sync: 'Y' };
  const circuit = await loadCircuit({ devices: [{ type: 'ads1256', id: 'd', ain0: -2.5, pins }] });
  const w = createWorld({ circuit, port });
  const drive = (pin, level) => port.driver(pin, level, null);
  const advance = (us) => {
    const end = now + us;
    while (port.nextDueUs() <= end) { now = port.nextDueUs(); port.fireDue(); }
    now = end;
  };
  const transfer = (b) => {
    let value = 0, driven = true;
    for (let bit = 7; bit >= 0; bit--) {
      drive('S', 1);
      drive('M', (b >> bit) & 1);
      drive('S', 0);
      const level = port.level('I');
      if (level !== 0 && level !== 1) driven = false;
      value = (value << 1) | level;
    }
    return driven ? value : null;
  };
  drive('C', 1);
  drive('S', 0);
  drive('R', 1);
  drive('Y', 1);
  advance(100);
  assert.equal(port.level('D'), 0);
  drive('C', 0);
  assert.equal(transfer(0x01), null);
  assert.equal(port.level('D'), 1);
  assert.equal(transfer(0), 0xc0);
  w.send({ device: 'd', action: 'set', ain0: 2.5 });
  w.pump();
  advance(34);
  assert.deepEqual([transfer(0), transfer(0)], [0, 1], 'remaining bytes belong to the old sample');
  assert.deepEqual([transfer(1), transfer(0), transfer(0), transfer(0)], [null, 0x40, 0, 0]);
  drive('C', 1);
  drive('Y', 0);
  const count = w.report().d.state.conversions;
  advance(1000);
  assert.equal(port.level('D'), 1);
  assert.equal(w.report().d.state.conversions, count);
  drive('Y', 1);
  advance(100);
  assert.equal(port.level('D'), 0);
  drive('C', 0);
  [0x51, 0, 0x78].forEach(transfer);
  drive('R', 0);
  [0x51, 0, 0x23].forEach(transfer);
  advance(500);
  assert.equal(port.level('D'), 1);
  assert.equal(w.report().d.state.mux, 1);
  drive('R', 1);
  advance(100);
  assert.equal(port.level('D'), 0);
  assert.equal(w.report().d.state.unmodeled, 0);
});

test('UNO ADS1256@1.6.0 reads single-ended and differential voltages before and after live stimulus',
  { skip: process.env.ITERB_E2E !== '1' }, async (t) => {
    const ctx = await createContext({ quiet: true });
    const control = {};
    let output = '', sent = false;
    const r = await simulate(ctx, {
      sketch: fileURLToPath(new URL('./sketches/w2m_ads1256/', import.meta.url)),
      fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['ADS1256@1.6.0'],
      duration: '10s', until: 'W2M done', control,
      circuit: { devices: [{
        id: 'adc', type: 'ads1256', ain0: 1.25, ain2: 0.125, ain3: 0.625,
        pins: { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10', drdy: 'D2', rst: 'D8', sync: 'D9' },
      }] },
      onSerial(chunk) {
        output += chunk;
        if (!sent && /ready1\r?\n/.test(output)) {
          sent = true;
          control.send({ device: 'adc', action: 'set', ain0: -0.75, ain2: 0.5, ain3: -0.375 });
        }
      },
    });
    assert.equal(r.stoppedBy, 'until', r.serial);
    assert.ok(sent, r.serial);
    const lines = r.serial.split(/\r?\n/);
    for (const [tag, expected] of [['v1', [1.25, -0.5]], ['v2', [-0.75, 0.875]]]) {
      const actual = numbers(lines, tag);
      assert.equal(actual.length, 2);
      actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) <= 0.002, r.serial));
      t.diagnostic(`${tag} ${actual.join(' ')} V`);
    }
    assert.equal(r.devices.adc.level, 'device');
    assert.equal(r.devices.adc.state.unmodeled, 0);
  });
