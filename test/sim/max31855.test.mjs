/**
 * [INPUT]: McuPort with a fake engine, createWorld/loadCircuit, the max31855 device.
 * [OUTPUT]: MAX31855 (19-5793 Rev 5) facts without firmware: no result before tCONV_PU, background 100 ms conversions that update
 *           only while CS is high, the 32-bit frame (Tables 2–5: signed 14-bit thermocouple, fault D16, signed 12-bit internal,
 *           SCV/SCG/OC), the open-circuit pattern D31 0 / D[30:18] all ones, and identical bits over hardware and bit-banged SPI.
 * [POS]: Unit regression for src/sim/devices/input/max31855.mjs.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

function bench() {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => false, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {},
    spiIndex: (sck, mosi) => (sck === 'S' && (mosi === undefined || mosi === 'M') ? 0 : -1) };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges', 'spi'], resolve: (n) => n, hw, buses: { spi: 1 } });
  port.powered = true;
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  return { port, advance };
}

async function world(device) {
  const b = bench();
  b.port.driver('C', 1, null);
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'tc', type: 'max31855', ...device }] }), port: b.port, onEvent: () => {} });
  return { ...b, w, state: () => w.report().tc.state, set: (a) => { w.send({ device: 'tc', action: 'set', ...a }); w.pump(); } };
}

const hwRead = (b) => {
  b.port.driver('C', 0, null);
  const bus = b.port.spiBus('S');
  let v = 0;
  for (let i = 0; i < 4; i++) v = (v * 256) + bus.transfer(0, { duplex: true });
  b.port.driver('C', 1, null);
  return v >>> 0;
};

/* Adafruit_SPIDevice 软件 SPI 模式 0：SCK 高 → 读 MISO → SCK 低 */
const bitRead = (b) => {
  let v = 0;
  b.port.driver('C', 0, null);
  for (let i = 0; i < 32; i++) { b.port.driver('K', 1, null); v = v * 2 + (b.port.level('Q') === 1 ? 1 : 0); b.port.driver('K', 0, null); }
  b.port.driver('C', 1, null);
  return v >>> 0;
};

test('max31855: nothing before tCONV_PU, then the 32-bit frame of Tables 2-5', async () => {
  const b = await world({ pins: { sck: 'S', cs: 'C', miso: 'Q' }, temperature: 100.75, coldJunction: 25 });
  b.advance(199_000);
  assert.equal(hwRead(b), 0xffffffff, 'no guaranteed result yet: SO not driven');
  assert.equal(b.state().unmodeled, 1);
  b.advance(2_000);
  // Table 4: +100.75 → 0000 0110 0100 11; Table 5: +25.0000 → 0001 1001 0000.
  assert.equal(hwRead(b), ((0b00000110010011 << 18) | (0x190 << 4)) >>> 0);
  b.set({ temperature: -250, coldJunction: -0.0625 });
  b.advance(100_000);
  // Table 4: -250.00 → 1111 0000 0110 00; Table 5: -0.0625 → 1111 1111 1111.
  assert.equal(hwRead(b), ((0b11110000011000 * 2 ** 18) + (0xfff << 4)) >>> 0);
  assert.deepEqual([b.state().reading.celsius, b.state().reading.internal], [-250, -0.0625]);
});

test('max31855: faults set D16 and their own bit; open reads D31 0 and D[30:18] all ones', async () => {
  const b = await world({ pins: { sck: 'S', cs: 'C', miso: 'Q' }, temperature: 20 });
  b.set({ open: true });
  b.advance(201_000);
  let v = hwRead(b);
  assert.equal(v >>> 18, 0x1fff);
  assert.equal(v & 0x1000f, 0x10001);
  b.set({ open: false, shortGnd: true });
  b.advance(100_000);
  v = hwRead(b);
  assert.equal(v & 0x1000f, 0x10002);
  assert.equal(b.state().unmodeled, 1, 'the temperature bits while shorted are not defined');
  b.set({ shortGnd: false, shortVcc: true });
  b.advance(100_000);
  assert.equal(hwRead(b) & 0x1000f, 0x10004);
});

test('max31855: data is only updated while CS is high; bit-banged mode 0 reads the same bits', async () => {
  const b = await world({ pins: { sck: 'K', cs: 'C', miso: 'Q' }, temperature: 25, coldJunction: 25 });
  b.advance(201_000);
  const first = bitRead(b);
  assert.equal(first, ((100 << 18) | (0x190 << 4)) >>> 0);
  b.set({ temperature: 30 });
  b.port.driver('C', 0, null);
  b.advance(150_000);
  b.port.driver('C', 1, null);
  assert.equal(bitRead(b), first, 'the conversion that ended with CS low did not update the output');
  b.advance(100_000);
  assert.equal(bitRead(b) >>> 18, 120);
  assert.equal(b.port.level('Q'), null, 'SO is high impedance with CS high');
});
