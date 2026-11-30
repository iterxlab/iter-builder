/** XL9535 / XL9555 against the public circuit/world path; expected bytes come from the XINLUDA Rev 2.3 datasheet, not from the model. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(type, pins, options = {}) {
  const t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'i2c', 'edges'], resolve: (n) => n,
    hw: { nowUs: () => t, input() {}, adcPin: () => false, analog() {}, i2cIndex: () => 0 }, buses: { i2c: 1 } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'chip', type, pins: { sda: 'SDA', scl: 'SCL', ...pins }, ...options }] }), port, onEvent() {} });
  const bus = port.i2c[0];
  return {
    port, state: () => w.report().chip.state,
    power(on) { w.send({ device: 'chip', power: on }); w.pump(); },
    write(address, ...bytes) { bus.start(); const ack = bus.connect(address, true); for (const b of bytes) bus.write(b); bus.stop(); return ack; },
    read(address, count, pointer) {
      if (pointer !== undefined) { bus.start(); bus.connect(address, true); bus.write(pointer); }
      bus.start(); bus.connect(address, false); const bytes = Array.from({ length: count }, (_, i) => bus.read(i + 1 < count)); bus.stop(); return bytes;
    },
  };
}

test('xl9535: catalog chips from the ordering table, compile, address range 0x20..0x27, reset values of Tables 9-14', async () => {
  const catalog = new Map(describeDevices().map((d) => [d.type, d]));
  assert.deepEqual(catalog.get('xl9535').chips, ['XL9535', 'XL9535D', 'XL9535SS', 'XL9535QF24']);
  assert.deepEqual(catalog.get('xl9555').chips, ['XL9555', 'XL9555D', 'XL9555SS', 'XL9555QF24']);
  for (const t of ['xl9535', 'xl9555']) assert.deepEqual(compileDescriptor(DESCRIPTORS[t]).problems, []);
  assert.deepEqual(DESCRIPTORS.xl9535.address.allowed, [0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27]);
  const w = await world('xl9535', { p00: 'net:a' }, { address: 0x27 });
  assert.equal(w.write(0x20, 2), false, 'only the strapped address acknowledges');
  assert.deepEqual(w.read(0x27, 2, 2), [0xff, 0xff], 'output ports FFh');
  assert.deepEqual(w.read(0x27, 2, 4), [0, 0], 'polarity inversion 00h');
  assert.deepEqual(w.read(0x27, 2, 6), [0xff, 0xff], 'configuration FFh');
  assert.equal(w.port.level('net:a'), null, 'all 16 I/Os start as high-impedance inputs');
});

test('xl9535: a byte after the first goes to the other register of the pair, on write and read (9.6.1, 9.6.2)', async () => {
  const w = await world('xl9535', { p00: 'net:a', p10: 'net:b' });
  w.write(0x20, 3, 0x00, 0xfe); // Output Port 1 then Output Port 0
  assert.deepEqual(w.read(0x20, 1, 2), [0xfe]);
  assert.deepEqual(w.read(0x20, 1, 3), [0x00]);
  assert.deepEqual(w.read(0x20, 4, 3), [0x00, 0xfe, 0x00, 0xfe], 'reads alternate inside the pair, the pointer never leaves it');
  w.write(0x20, 6, 0xfe, 0xfe, 0xff); // Configuration 0, 1, then 0 again
  assert.deepEqual(w.read(0x20, 2, 6), [0xff, 0xfe]);
  w.write(0x20, 6, 0xfe);
  assert.equal(w.port.level('net:a'), 0, 'P00 output follows Output Port 0 bit 0');
  assert.equal(w.port.level('net:b'), 0, 'P10 output follows Output Port 1 bit 0');
  w.write(0x20, 2, 0xff);
  assert.equal(w.port.level('net:a'), 1, 'push-pull high');
});

test('xl9535: input port reads pins regardless of direction, polarity inverts only the read, writes to it are ignored', async () => {
  const w = await world('xl9535', { p00: 'net:a', p01: 'D2', p17: 'D3' });
  w.port.driver('D2', 0, null); w.port.driver('D3', 1, null);
  w.write(0x20, 6, 0xfe); w.write(0x20, 2, 0xfe); // P00 output low
  const [in0, in1] = w.read(0x20, 2, 0);
  assert.equal(in0 & 0x03, 0x00, 'P00 (output, driven low) and P01 (input, held low) read 0');
  assert.equal(in1 & 0x80, 0x80, 'P17 input held high');
  w.write(0x20, 4, 0x02);
  assert.equal(w.read(0x20, 1, 0)[0] & 0x03, 0x02, 'polarity bit 1 inverts P01 in the read');
  assert.equal(w.port.level('D2'), 0, 'polarity does not touch the pin');
  w.write(0x20, 0, 0x55);
  assert.equal(w.read(0x20, 1, 0)[0] & 0x03, 0x02, 'writing the input port has no effect');
  assert.ok(w.state().writes >= 1);
});

test('xl9535 inputs float, xl9555 inputs carry the weak pull-up (9.4, Figure 13)', async () => {
  const a = await world('xl9535', { p05: 'net:x' });
  assert.equal(a.port.level('net:x'), null);
  const b = await world('xl9555', { p05: 'net:x' });
  assert.equal(b.port.level('net:x'), 1);
  b.write(0x20, 6, 0xdf); b.write(0x20, 2, 0xdf);
  assert.equal(b.port.level('net:x'), 0, 'configured as output the pull-up yields to the push-pull low');
});

test('xl9535: INT asserts on an input change, clears on reading that port or on return, ports independent, outputs never interrupt (9.5)', async () => {
  const w = await world('xl9535', { p00: 'D2', p10: 'D3', p11: 'net:o', int: 'D4' });
  w.port.wirePull('D4', 1);
  w.port.driver('D2', 1, null); w.port.driver('D3', 1, null);
  w.read(0x20, 2, 0); // take a snapshot of both ports
  assert.equal(w.port.level('D4'), 1);
  w.port.driver('D2', 0, null);
  assert.equal(w.port.level('D4'), 0, 'P00 change asserts INT');
  w.port.driver('D2', 1, null);
  assert.equal(w.port.level('D4'), 1, 'returning to the previous state releases INT');
  w.port.driver('D3', 0, null);
  assert.equal(w.port.level('D4'), 0);
  w.read(0x20, 1, 0);
  assert.equal(w.port.level('D4'), 0, 'reading port 0 does not clear the port 1 interrupt');
  w.read(0x20, 1, 1);
  assert.equal(w.port.level('D4'), 1, 'reading port 1 clears it');
  w.write(0x20, 7, 0xfd); w.write(0x20, 3, 0x00);
  assert.equal(w.port.level('D4'), 1, 'an output pin changing level is not an interrupt');
  assert.equal(w.state().interrupt, false);
  w.power(false);
  assert.equal(w.write(0x20, 0), false, 'unpowered device NACKs');
  w.power(true);
  assert.deepEqual(w.read(0x20, 2, 6), [0xff, 0xff], 'power-on reset restores defaults');
  assert.equal(w.state().unmodeled, 0);
});
