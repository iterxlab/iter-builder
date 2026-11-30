/**
 * [INPUT]: McuPort with a fake engine, createWorld/loadCircuit, the mt6701 and mt6701-ssi devices.
 * [OUTPUT]: MT6701 (MagnTek Rev.1.8) facts without firmware: 0x03/0x04 angle layout and the "0x03 first" latch, address 0x06/0x46,
 *           EEPROM registers and the 0xB3/0x05 programming key surviving a power cycle, the 600 ms quiet time, the 24-bit SSI frame with
 *           Mg[3:0] and CRC-6 (x^6 + x + 1) over hardware and bit-banged SPI, and the unmodeled cases.
 * [POS]: Unit regression for src/sim/devices/input/mt6701.mjs; the CRC is recomputed here by polynomial long division on the bit string.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'i2c', 'spi'];
async function world(device) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => false, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: (sck) => (sck === 'K' ? 0 : -1) };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1 } });
  port.powered = true;
  port.driver('C', 1, null);
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'e', ...device }] }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const send = (s) => { w.send(s); w.pump(); };
  const reasons = () => events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.reason);
  return { port, bus: port.i2c[0], advance, send, reasons, events, state: () => w.report().e.state };
}
const i2cWrite = (bus, addr, bytes) => { bus.start(); const ack = bus.connect(addr, true); for (const b of bytes) bus.write(b); bus.stop(); return ack; };
const i2cRead = (bus, addr, reg, n) => {
  bus.start(); bus.connect(addr, true); bus.write(reg);
  bus.start(); const ack = bus.connect(addr, false);
  const out = ack ? Array.from({ length: n }, (_, i) => bus.read(i < n - 1)) : null;
  bus.stop();
  return out;
};

/* CRC-6 x^6 + x + 1 by long division of the 18 data bits followed by six zero bits (MSB first, no initial value) */
function crcByDivision(data18) {
  const bits = [...data18.toString(2).padStart(18, '0')].map(Number).concat([0, 0, 0, 0, 0, 0]);
  const poly = [1, 0, 0, 0, 0, 1, 1];
  for (let i = 0; i < 18; i++) if (bits[i]) for (let j = 0; j < poly.length; j++) bits[i + j] ^= poly[j];
  return parseInt(bits.slice(18).join(''), 2);
}

test('mt6701: angle in 0x03 (Angle[13:6]) and 0x04 bit7..2 (Angle[5:0]), single-byte reads per Figure-20', async () => {
  const b = await world({ type: 'mt6701', pins: { sda: 'A', scl: 'B' }, angle: 123.45 });
  // floor(123.45 / 360 * 16384) = 5618 = 87 * 64 + 50
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x03, 1), [87]);
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x04, 1), [50 << 2]);
  assert.equal(b.state().code, 5618);
  assert.equal(i2cRead(b.bus, 0x46, 0x03, 1), null, 'default slave ID is 0x06');
  const alt = await world({ type: 'mt6701', pins: { sda: 'A', scl: 'B' }, address: '0x46', angle: 359.99 });
  assert.deepEqual(i2cRead(alt.bus, 0x46, 0x03, 1), [255]);
  assert.deepEqual(b.reasons(), []);
});

test('mt6701: reading 0x03 latches the sample that 0x04 completes; out-of-order and burst reads are unmodeled', async () => {
  const b = await world({ type: 'mt6701', pins: { sda: 'A', scl: 'B' }, angle: 90 }); // 4096 = 64 * 64 + 0
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x03, 1), [64]);
  b.send({ device: 'e', action: 'set', angle: 90 + 360 / 16384 * 5 }); // 4101
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x04, 1), [0], 'low bits of the latched 4096');
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x04, 1), [5 << 2], 'no latch: current sample, unmodeled');
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x03, 2), [64, 5 << 2], 'burst read: auto-increment assumed, unmodeled');
  assert.equal(b.state().unmodeled, 2);
});

test('mt6701: EEPROM registers, the 0x09 = 0xB3 / 0x0A = 0x05 programming key, 600 ms quiet time and power cycle', async () => {
  const b = await world({ type: 'mt6701', pins: { sda: 'A', scl: 'B' } });
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x30, 1), [0], 'factory content not given: 0, unmodeled');
  i2cWrite(b.bus, 0x06, [0x31, 0x7f]);
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x31, 1), [0x7f]);
  i2cWrite(b.bus, 0x06, [0x09, 0xb3]); i2cWrite(b.bus, 0x06, [0x0a, 0x05]);
  assert.equal(b.state().programs, 1);
  i2cWrite(b.bus, 0x06, [0x31, 0x10]);
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x31, 1), [0x7f], 'the write inside 600 ms was not executed');
  b.advance(600_000);
  i2cWrite(b.bus, 0x06, [0x31, 0x22]);
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x31, 1), [0x22]);
  b.send({ device: 'e', power: false }); b.send({ device: 'e', power: true });
  assert.deepEqual(i2cRead(b.bus, 0x06, 0x31, 1), [0x7f], 'power-up restores the programmed EEPROM content');
  i2cWrite(b.bus, 0x06, [0x28, 0x08]);
  assert.match(b.reasons().at(-1), /not in the datasheet register map/);
  i2cWrite(b.bus, 0x06, [0x29, 0x02]); // DIR = CW
  i2cRead(b.bus, 0x06, 0x03, 1);
  assert.match(b.reasons().at(-1), /DIR \/ ZERO/);
  assert.equal(b.state().unmodeled, 5);
});

/* SSI frame for angle code A, status S: (A << 4 | S) << 6 | CRC */
const expectedFrame = (codeValue, status) => { const d = (codeValue << 4) | status; return d * 64 + crcByDivision(d); };

test('mt6701-ssi: 24-bit frame D13..D0, Mg[3:0], CRC-6 over hardware SPI (mode 1)', async () => {
  const b = await world({ type: 'mt6701-ssi', pins: { sck: 'K', cs: 'C', miso: 'Q' }, angle: 200, field: 'weak', push: true });
  const read = (mode = 1) => {
    b.port.driver('C', 0, null);
    const bus = b.port.spiBus('K');
    let v = 0; for (let i = 0; i < 3; i++) v = v * 256 + bus.transfer(0xff, { mode, duplex: true });
    b.port.driver('C', 1, null);
    return v;
  };
  // floor(200 / 360 * 16384) = 9102; Mg = weak (2) | push (4) = 6
  const frame = read();
  assert.equal(frame, expectedFrame(9102, 6));
  assert.equal(frame >> 10, 9102);
  b.send({ device: 'e', action: 'set', field: 'strong', push: false, trackLoss: true });
  assert.equal(read(2), expectedFrame(9102, 1 | 8));
  assert.equal(b.state().unmodeled, 0);
  read(0);
  assert.equal(b.state().unmodeled, 1, 'mode 0 samples on the rising edge');
});

test('mt6701-ssi: bit-banged CLK idles high; DO is valid at each falling edge; clocks past 24 are unmodeled', async () => {
  const b = await world({ type: 'mt6701-ssi', pins: { sck: 'S', cs: 'C', miso: 'Q' }, angle: 45.5 });
  b.port.driver('S', 1, null);
  b.port.driver('C', 0, null);
  let v = 0;
  for (let i = 0; i < 24; i++) { b.port.driver('S', 0, null); v = v * 2 + (b.port.level('Q') === 1 ? 1 : 0); b.port.driver('S', 1, null); }
  // floor(45.5 / 360 * 16384) = 2070
  assert.equal(v, expectedFrame(2070, 0));
  for (let i = 0; i < 8; i++) { b.port.driver('S', 0, null); b.port.driver('S', 1, null); }
  b.port.driver('C', 1, null);
  assert.equal(b.state().unmodeled, 1);
});
