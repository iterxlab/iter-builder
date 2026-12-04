/**
 * [INPUT] SPI descriptors, register-bus harness, public simulate API and locked UNO libraries.
 * [OUTPUT] Catalog checks, I2C/SPI register comparisons and live-stimulus firmware readings.
 * [POS] Regression coverage for the four-wire BMP580, LPS25H and L3G4200D models.
 * [PROTOCOL] Bosch Sensortec BMP580 Datasheet BST-BMP580-DS004-02 rev 1.2 §§4.5, 5.5,
 * ST LPS25H DocID023722 Rev 3 §5.3 and ST L3G4200D Doc ID 17116 Rev 3 §5.2.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import bmp580, { bmp580Spi, bmp580SpiDescriptor } from '../../src/sim/devices/described/bmp580.mjs';
import lps25h, { lps25hSpi, lps25hSpiDescriptor } from '../../src/sim/devices/described/lps25h.mjs';
import l3g4200d, { l3g4200dSpi, l3g4200dSpiDescriptor } from '../../src/sim/devices/described/l3g4200d.mjs';
import { BOARDS, numbers } from './described-firmware.mjs';
import { oneSpi, world } from './described-harness.mjs';
import { deviceIo } from './fixtures/device-io.mjs';

const devices = [
  [bmp580Spi, bmp580SpiDescriptor, bmp580],
  [lps25hSpi, lps25hSpiDescriptor, lps25h],
  [l3g4200dSpi, l3g4200dSpiDescriptor, l3g4200d],
];
const temporarilyRegistered = [];
before(() => {
  for (const [def] of devices) {
    if (!DEVICE_TYPES.has(def.type)) {
      DEVICE_TYPES.set(def.type, def);
      temporarilyRegistered.push(def.type);
    }
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const spiPins = { mosi: 'M', miso: 'I', sck: 'S', cs: 'C' };
const i2cPins = { sda: 'SDA', scl: 'SCL' };

test('SPI-only catalog definitions round-trip and describe every world state field', async () => {
  for (const [def, raw] of devices) {
    const json = JSON.parse(JSON.stringify(raw));
    assert.deepEqual(json, raw);
    assert.deepEqual(compileDescriptor(json).problems, []);
    assert.deepEqual(compileDescriptor(raw).problems, []);
    const chip = raw.type.split('-')[0];
    const expectedChips = [chip.toUpperCase()];
    assert.deepEqual(raw.chips, expectedChips);
    assert.deepEqual(def.chips, expectedChips);
    assert.equal(def.chipsBy, undefined); // Each type models a single fixed chip.
    assert.equal(def.type, raw.type);
    assert.equal('address' in raw || 'address' in def.params, false);
    assert.ok(raw.map.every((entry) => !('onPointer' in entry) && entry.at <= raw.spi.header.address.mask));
    assert.deepEqual(def.pins, ['mosi', 'sck', 'cs']);
    assert.ok(def.needs.includes('spi'));
    assert.ok(def.optionalPins.includes('miso'));
    assert.deepEqual(JSON.parse(JSON.stringify(def.setParams)), JSON.parse(JSON.stringify(DEVICE_TYPES.get(chip).setParams)));
    assert.ok(def.actions.includes('set') && Object.keys(def.setParams).length);
    for (const param of Object.values(def.setParams)) {
      assert.ok(param.description.trim());
      assert.ok(param.unit === null || typeof param.unit === 'string');
    }
    for (const action of def.actions.filter((a) => a !== 'set')) assert.equal(typeof def.validate?.[action], 'function');

    // oneSpi loads the circuit and constructs a real device world.
    const state = (await oneSpi(raw.type)).state();
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
    assert.equal(state.unmodeled, 0);
    assert.deepEqual(def.observations.map((o) => o.path).sort(), Object.keys(state).sort());
    for (const { path, type } of def.observations) {
      assert.equal(type, Array.isArray(state[path]) ? 'array' : typeof state[path], raw.type + '.' + path);
    }
  }
});

// Run each register script against independent devices on a single clock. ST
// puts MS in bit 7 of the Wire sub-address and bit 6 of the SPI header.
async function pair(chip, mode, initial) {
  const addr = { bmp580: 0x46, lps25h: 0x5d, l3g4200d: 0x69 }[chip];
  const w = await world([
    { id: 'i2c', type: chip, pins: i2cPins, ...initial },
    { id: 'spi', type: chip + '-spi', pins: spiPins, ...initial },
  ]);
  const ms = (n, mask) => chip !== 'bmp580' && n > 1 ? mask : 0;
  return {
    advance: w.advance,
    read(at, expected) {
      const n = expected.length;
      assert.deepEqual(w.readReg(addr, at | ms(n, 0x80), n), expected);
      assert.deepEqual(w.txn([0x80 | at | ms(n, 0x40), ...Array(n).fill(0)], mode), [0xff, ...expected]);
    },
    write(at, ...bytes) {
      assert.ok(w.write(addr, [at | ms(bytes.length, 0x80), ...bytes]));
      w.txn([at | ms(bytes.length, 0x40), ...bytes], mode);
    },
    set(values) {
      for (const device of ['spi', 'i2c']) w.send({ device, action: 'set', ...values });
    },
    checkState() {
      assert.deepEqual(w.state('spi'), w.state('i2c'));
      assert.equal(w.state('spi').unmodeled, 0);
    },
  };
}

const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const le24 = (v) => [...le16(v), (v >> 16) & 0xff];
for (const mode of [0, 3]) {
  test(`BMP580 mode ${mode} matches Wire for forced conversions, interrupts and soft reset`, async () => {
    const w = await pair('bmp580', mode, { pressure: 101325, temperature: 23.75 });
    w.read(0x01, [0x50, 0x32]);
    w.read(0x27, [0x10, 0x02]);
    w.read(0x27, [0]);
    w.read(0x30, [0x03, 0]);
    w.read(0x36, [0, 0x70]);
    w.write(0x15, 1);
    w.write(0x36, 0x40, 0x72); // OSR 1x, pressure enabled, forced from deep standby.
    w.advance(5999);
    w.read(0x1d, Array(6).fill(0x7f));
    w.advance(1);
    w.read(0x1d, [...le24(23.75 * 65536), ...le24(101325 * 64)]);
    w.read(0x27, [1]);
    w.read(0x37, [0x70]);
    w.set({ pressure: 85321.5, temperature: -2.25 });
    w.write(0x37, 0x72);
    w.advance(6000);
    w.read(0x1d, [...le24(-2.25 * 65536), ...le24(85321.5 * 64)]);
    w.checkState();
    w.write(0x7e, 0xb6);
    w.read(0x27, [0x10]);
    w.read(0x1d, Array(6).fill(0x7f));
    w.checkState();
  });

  test(`LPS25H mode ${mode} matches Wire for offset, 25 Hz sampling and read-to-clear status`, async () => {
    const w = await pair('lps25h', mode, { pressure: 1002.25, temperature: 23.75 });
    w.read(0x0f, [0xbd, 0x05]);
    w.read(0x28, le24(760 * 4096));
    w.read(0x20, [0, 0, 0, 0]);
    w.write(0x08, ...le24(10 * 4096));
    w.write(0x20, 0xc0);
    w.advance(39999);
    w.read(0x27, [0]);
    w.advance(1);
    w.read(0x27, [3, ...le24(992.25 * 4096), ...le16((23.75 - 42.5) * 480)]);
    w.read(0x27, [0]);
    w.set({ pressure: 910.5, temperature: 51.25 });
    w.advance(80000);
    w.read(0x27, [0x33, ...le24(900.5 * 4096), ...le16((51.25 - 42.5) * 480)]);
    w.checkState();
    w.write(0x21, 0x04);
    w.read(0x08, [0, 0, 0]);
    w.read(0x20, [0, 0]);
    w.checkState();
  });

  test(`L3G4200D mode ${mode} matches Wire for range, axis samples and status`, async () => {
    const w = await pair('l3g4200d', mode, { x: 17.5, y: -35, z: 52.5 });
    w.read(0x0f, [0xd3]);
    w.read(0x20, [7, 0, 0, 0, 0, 0]);
    w.write(0x20, 0x0f, 0, 0, 0x10);
    w.advance(9999);
    w.read(0x27, Array(7).fill(0));
    w.advance(1);
    w.read(0x27, [0x0f, ...le16(1000), ...le16(-2000), ...le16(3000)]);
    w.read(0x27, [0]);
    w.set({ x: -350, y: 70, z: 175 });
    w.advance(20000);
    w.read(0x27, [0xff, ...le16(-20000), ...le16(4000), ...le16(10000)]);
    w.write(0x20, 7);
    w.advance(20000);
    w.read(0x27, [0]);
    w.checkState();
  });
}

// Exercise every mapped register at reset, including read-only / write-only
// ports and their access side effects. Then compare a single-byte write and its
// readback at every address. A zero value keeps continuous and FIFO modes off.
for (const [def, raw, i2c] of devices) {
  test(def.type + ' register map reads and writes match the I2C device', async () => {
    const chip = i2c.type;
    const addr = i2c.address.default;
    const w = await world([
      { id: 'i2c', type: chip, pins: i2cPins },
      { id: 'spi', type: def.type, pins: spiPins },
    ]);
    const registers = i2c.map.filter(({ at }) => at < 0x80);
    assert.deepEqual(raw.map.map(({ at }) => at), registers.map(({ at }) => at));
    for (const { at } of registers) {
      const readBoth = () => {
        assert.deepEqual(w.txn([at | 0x80, 0], 3).slice(1), w.readReg(addr, at, 1), 'register ' + at);
      };
      readBoth();
      w.txn([at, 0], 0);
      assert.ok(w.write(addr, [at, 0]));
      readBoth();
      assert.deepEqual(w.state('spi'), w.state('i2c'), 'state after register ' + at);
    }
  });
}

test('BMP580 defers both output registers until CS rises when a conversion finishes mid-read', () => {
  const h = deviceIo(bmp580Spi, { pressure: 100000, temperature: 12.25 });
  const spi = h.spi();
  const write = (at, v) => {
    spi.select(true);
    spi.byte(at, 3);
    spi.byte(v, 3);
    spi.select(false);
  };
  write(0x36, 0x40);
  write(0x37, 0x72);
  h.advance(6000);
  h.device.actions.set({ pressure: 97531.25, temperature: -5.75 });
  write(0x37, 0x72);
  spi.select(true);
  spi.byte(0x9d, 3);
  const bytes = [spi.byte(0, 3)];
  h.advance(6000);
  assert.equal(h.device.state().measurements, 2);
  assert.equal(h.device.state().press, 100000 * 64);
  for (let i = 1; i < 6; i++) bytes.push(spi.byte(0, 3));
  assert.deepEqual(bytes, [...le24(12.25 * 65536), ...le24(100000 * 64)]);
  spi.select(false);
  assert.equal(h.device.state().temp, (-5.75 * 65536) & 0xffffff);
  assert.equal(h.device.state().press, 97531.25 * 64);
  assert.equal(h.device.state().unmodeled, 0);
});

for (const [chip, idReg, id, ctrl, reset, config] of [
  ['bmp580', 0x01, 0x50, 0x36, 0, 0x40],
  ['lps25h', 0x0f, 0xbd, 0x20, 0, 0xc0],
  ['l3g4200d', 0x0f, 0xd3, 0x23, 0, 0x10],
]) {
  test(`${chip} handles invalid modes, reserved addresses and device power loss`, async () => {
    const s = await oneSpi(chip + '-spi');
    for (const mode of [1, 2]) {
      assert.deepEqual(s.txn([idReg | 0x80, 0], mode), [0xff, 0xff]);
      s.txn([ctrl, config], mode);
      assert.deepEqual(s.txn([ctrl | 0x80, 0]), [0xff, reset]);
    }
    assert.equal(s.state().unmodeled, 4);
    s.txn([0x80, 0]);
    s.txn([0, 1]);
    assert.equal(s.state().unmodeled, 6);
    s.txn([ctrl, config]);
    assert.deepEqual(s.txn([ctrl | 0x80, 0]), [0xff, config]);
    s.send({ device: 'd', power: false });
    assert.deepEqual(s.txn([idReg | 0x80, 0]), [0xff, 0xff]);
    s.send({ device: 'd', power: true });
    assert.deepEqual(s.txn([idReg | 0x80, 0]), [0xff, id]);
    assert.deepEqual(s.txn([ctrl | 0x80, 0]), [0xff, reset]);
  });

  if (chip === 'bmp580') continue;
  test(`${chip} SIM gates SDO and an extra byte without MS is rejected`, async () => {
    const s = await oneSpi(chip + '-spi');
    s.txn([ctrl, config | 1]);
    assert.deepEqual(s.txn([0x8f, 0]), [0xff, 0xff]);
    s.txn([ctrl, config]); // MOSI is still accepted with SDO disabled.
    assert.deepEqual(s.txn([0x8f, 0]), [0xff, id]);
    assert.equal(s.state().unmodeled, 0);
    assert.deepEqual(s.txn([0x8f, 0, 0]), [0xff, id, 0xff]);
    s.txn([ctrl, config, 0x33]);
    assert.equal(s.state().unmodeled, 2);
    assert.deepEqual(s.txn([0xc0 | ctrl, 0, 0]).slice(1), [config, 0]);
  });
}

const busio = 'Adafruit BusIO@1.17.4';
const unified = 'Adafruit Unified Sensor@1.1.15';
async function runFirmware(chip, lockedLibraries, parts, change) {
  const ctx = await createContext({ quiet: true });
  const control = {};
  let output = '';
  let updated = false;
  const r = await simulate(ctx, {
    sketch: fileURLToPath(new URL(`./sketches/w2m_spi_dual_${chip}/`, import.meta.url)),
    fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries,
    duration: '3s', until: 'done', control, circuit: { devices: parts },
    onSerial(chunk) {
      output += chunk;
      if (!updated && /update\r?\n/.test(output)) {
        updated = true;
        for (const { id } of parts) control.send({ device: id, action: 'set', ...change });
      }
    },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.equal(updated, true, r.serial);
  for (const { id } of parts) {
    assert.equal(r.devices[id].level, 'device');
    assert.equal(r.devices[id].state.unmodeled, 0, id);
  }
  return r.serial.split(/\r?\n/);
}

test('UNO SPI reads BMP580 pressure and temperature with Adafruit BMP5xx', { skip: process.env.ITERB_E2E !== '1' }, async () => {
  const lines = await runFirmware('bmp580', ['Adafruit BMP5xx Library@1.0.3', unified, busio],
    [{ id: 'spi', type: 'bmp580-spi', pins: BOARDS.uno.spi, pressure: 101325, temperature: 23.75 }],
    { pressure: 95650, temperature: -4.5 });
  assert.deepEqual(numbers(lines, 'begin'), [1]);
  assert.deepEqual(numbers(lines, 'first'), [1013.25, 23.75]);
  assert.deepEqual(numbers(lines, 'second'), [956.5, -4.5]);
});

test('UNO SPI reads LPS25H pressure and temperature with Adafruit LPS2X', { skip: process.env.ITERB_E2E !== '1' }, async () => {
  const lines = await runFirmware('lps25h', ['Adafruit LPS2X@2.0.6', unified, busio],
    [{ id: 'spi', type: 'lps25h-spi', pins: BOARDS.uno.spi, pressure: 1012.75, temperature: 51.25 }],
    { pressure: 802.5, temperature: 46.5 });
  assert.deepEqual(numbers(lines, 'begin'), [1]);
  assert.deepEqual(numbers(lines, 'first'), [1012.75, 51.25]);
  assert.deepEqual(numbers(lines, 'second'), [802.5, 46.5]);
});

test('UNO compares L3G4200D SPI modes 0 and 3 with Pololu L3G on Wire', { skip: process.env.ITERB_E2E !== '1' }, async () => {
  const first = { x: 17.5, y: -35, z: 52.5 };
  const lines = await runFirmware('l3g4200d', [busio, 'L3G@3.0.0'], [
    { id: 'spi', type: 'l3g4200d-spi', pins: BOARDS.uno.spi, ...first },
    { id: 'i2c', type: 'l3g4200d', pins: BOARDS.uno.i2c, ...first },
  ], { x: -175, y: 87.5, z: 3.5 });
  assert.deepEqual(numbers(lines, 'begin'), [0xd3, 0xd3, 0xd3]);
  for (const [tag, xyz] of [['first', [1000, -2000, 3000]], ['second', [-10000, 5000, 200]]]) {
    assert.deepEqual(numbers(lines, tag), [...xyz, ...xyz, ...xyz]);
  }
});
