/**
 * [INPUT]: McuPort with a fake engine, createWorld/loadCircuit, the max6675 device and the bit-level SPI decoder.
 * [OUTPUT]: MAX6675 (19-2235 Rev 3) facts without firmware: 220 ms conversion started by CS high and stopped by CS low,
 *           the 16-bit frame (D15 0, 12-bit 0.25 °C code, D2 open, D1 0, D0 three-state), no data before the first conversion,
 *           the same bits over hardware SPI bytes and over a bit-banged clock (first bit at CS fall, next bit at each SCK fall).
 * [POS]: Unit regression for src/sim/devices/input/max6675.mjs and the clock/next path of src/sim/world/wires.mjs.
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
  const b = bench(); const events = [];
  b.port.driver('C', 1, null);
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'tc', type: 'max6675', ...device }] }), port: b.port, onEvent: (e) => events.push(e) });
  return { ...b, w, events, state: () => w.report().tc.state };
}

const hwRead = (b) => {
  b.port.driver('C', 0, null);
  const bus = b.port.spiBus('S');
  const word = (bus.transfer(0, { duplex: true }) << 8) | bus.transfer(0, { duplex: true });
  b.port.driver('C', 1, null);
  return word;
};

/* Adafruit MAX6675 1.1.2 spiread()：SCK 低 → 读 SO → SCK 高；SCK 空闲低 */
const bitRead = (b, bits = 16, idle = 0) => {
  let v = 0;
  b.port.driver('K', idle, null);
  b.port.driver('C', 0, null);
  for (let i = 0; i < bits; i++) {
    b.port.driver('K', 0, null);
    v = (v << 1) | (b.port.level('Q') === 1 ? 1 : 0);
    b.port.driver('K', 1, null);
  }
  b.port.driver('C', 1, null);
  return v;
};

test('max6675: CS high starts a 220 ms conversion; the frame carries D15 0, the 0.25 °C code and D2', async () => {
  const b = await world({ pins: { sck: 'S', cs: 'C', miso: 'Q' }, temperature: 100.75 });
  b.advance(219_000);
  assert.equal(hwRead(b), 0xffff, 'no conversion has completed: SO is not driven and the bus idles high');
  assert.equal(b.state().unmodeled, 1);
  b.advance(219_000);
  assert.equal(hwRead(b), 0xffff, 'CS low stopped the conversion and CS high restarted it');
  b.advance(221_000);
  // 100.75 / 0.25 = 403 = 0x193 → 0x193 << 3 = 0x0c98; D0 three-state reads the idle 1.
  assert.equal(hwRead(b), 0x0c99);
  b.w.send({ device: 'tc', action: 'set', open: true, temperature: 1023.75 }); b.w.pump();
  assert.equal(hwRead(b) & 0x4, 0, 'the last completed conversion is read until a new one completes');
  b.advance(221_000);
  const v = hwRead(b);
  assert.equal(v & 0x4, 0x4, 'open thermocouple sets D2');
  assert.equal(v >> 3, 0xfff, 'full scale 1023.75 °C');
  assert.equal(b.state().reading.open, true);
});

test('max6675: bit-banged reads see the first bit at CS fall and the next bit after each SCK fall; D0 is released', async () => {
  const b = await world({ pins: { sck: 'K', cs: 'C', miso: 'Q' }, temperature: 25 });
  b.advance(230_000);
  // 25 / 0.25 = 100 = 0x64 → 0x0320; D0 not driven: the floating MISO reads 0 here.
  assert.equal(bitRead(b), 0x0320);
  assert.equal(b.port.level('Q'), null, 'SO is high impedance after CS rises');
  b.w.send({ device: 'tc', action: 'set', temperature: 0.25 }); b.w.pump();
  b.advance(230_000);
  assert.equal(bitRead(b), 0x0008);
  /* 库每次读完把 SCK 留在高电平：片选后的第一个下降沿前面没有上升沿，不是时钟周期，D15 不丢 */
  b.advance(230_000);
  assert.equal(bitRead(b, 16, 1), 0x0008);
});

test('max6675: MISO is not driven when the pin is not wired, and a power cycle forgets the last reading', async () => {
  const b = await world({ pins: { sck: 'S', cs: 'C' }, temperature: 50 });
  b.advance(230_000);
  assert.equal(hwRead(b), 0xffff, 'no miso wire: the firmware reads the idle bus');
  assert.equal(b.state().reads, 1, 'the device still saw the read');
  b.w.send({ device: 'tc', power: false }); b.w.pump();
  b.w.send({ device: 'tc', power: true }); b.w.pump();
  assert.equal(b.state().raw, null);
});
