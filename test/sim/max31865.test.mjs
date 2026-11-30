/**
 * [INPUT]: McuPort with a fake engine, createWorld/loadCircuit, the max31865 descriptor device (SPI-only), the bit-level SPI decoder.
 * [OUTPUT]: MAX31865 (19-6478 Rev 3) facts without firmware: POR register values, read/write address bytes with auto-increment and the
 *           7Fh wrap, invalid addresses reading FFh, the 1-shot conversion started when CS goes high, the Table 9 codes (round, PT100, 400 Ω),
 *           threshold faults, the RTD LSB fault bit, fault clear, automatic and manual fault detection cycles, the 1-shot + cycle rule,
 *           overvoltage halting updates, DRDY, the SPI mode check (1 and 3 only), and bit-banged modes 1 and 3 (CPOL taken at CS fall).
 * [POS]: Unit regression for src/sim/devices/described/max31865.mjs and the SPI-only / multi-mode / onRelease / onSet engine features.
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

async function world(device, mode = 1) {
  const b = bench(); const events = [];
  b.port.driver('C', 1, null);
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'rtd', type: 'max31865', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'Q', drdy: 'R' }, ...device }] }), port: b.port, onEvent: (e) => events.push(e) });
  const tx = (bytes, m = mode) => {
    b.port.driver('C', 0, null);
    const bus = b.port.spiBus('S', 'M');
    const out = bytes.map((x) => bus.transfer(x, { mode: m, duplex: true }));
    b.port.driver('C', 1, null);
    return out;
  };
  const read = (addr, n = 1) => tx([addr, ...new Array(n).fill(0)]).slice(1);
  const write = (addr, ...data) => { tx([0x80 | addr, ...data]); };
  return { ...b, w, events, tx, read, write, state: () => w.report().rtd.state, set: (a) => { w.send({ device: 'rtd', action: 'set', ...a }); w.pump(); } };
}

/* Adafruit readRTD()：清故障、开 VBIAS、等 10 ms、写 1-shot、等 65 ms、读 01h..02h */
const readRtd = (d) => {
  d.write(0, (d.read(0)[0] & ~0x2c) | 0x02);
  d.write(0, d.read(0)[0] | 0x80);
  d.advance(10_000);
  d.write(0, d.read(0)[0] | 0x20);
  d.advance(65_000);
  const [hi, lo] = d.read(1, 2);
  return (hi << 8) | lo;
};

test('max31865: POR values, address auto-increment, the 7Fh wrap and FFh for invalid addresses', async () => {
  const d = await world({});
  assert.deepEqual(d.read(0, 8), [0x00, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00, 0x00]);
  assert.deepEqual(d.read(0x7e, 4), [0xff, 0xff, 0x00, 0x00], 'invalid addresses read FFh and the address wraps 7Fh → 00h');
  assert.equal(d.state().unmodeled, 0, 'FFh from an invalid address is the datasheet behaviour, not an unmodeled access (pointer.unmappedRead)');
  d.write(3, 0x12, 0x34, 0x56, 0x78);
  assert.deepEqual(d.read(3, 4), [0x12, 0x34, 0x56, 0x78]);
  d.write(1, 0xaa);
  assert.equal(d.read(1)[0], 0x00, 'writing a read-only register changes nothing');
  assert.equal(d.port.level('R'), 1, 'DRDY idles high');
});

test('max31865: 1-shot starts when CS goes high and gives the Table 9 codes', async () => {
  const d = await world({ temperature: 0, rRef: 400 });
  assert.equal(readRtd(d), 8192 << 1, '0 °C: 100 Ω / 400 Ω × 32768');
  d.set({ temperature: -175 });
  assert.equal(readRtd(d) >> 1, 2394, 'Table 9: -175 °C → 29.22 Ω → 2394 (rounded)');
  d.set({ temperature: 400 });
  assert.equal(readRtd(d) >> 1, 20242);
  assert.equal(d.state().measurements, 3);
  /* 转换在 CS 变高后开始：写 1-shot 之后 51 ms 时还没完成 */
  d.write(0, 0x80 | 0x20);
  d.advance(51_000);
  assert.equal(d.read(0)[0] & 0x20, 0x20, 'D5 reads 1 while the conversion runs');
  assert.equal(d.port.level('R'), 1);
  d.advance(2_000);
  assert.equal(d.read(0)[0] & 0x20, 0, '1-shot self-clears');
  assert.equal(d.port.level('R'), 0, 'DRDY low with a new result');
  d.read(1, 2);
  assert.equal(d.port.level('R'), 1, 'reading the RTD data returns DRDY high');
});

test('max31865: open and shorted elements, thresholds, the LSB fault bit and fault clear', async () => {
  const d = await world({ temperature: 25 });
  d.write(5, 0x10, 0x00); // low threshold 0x1000 (15-bit 0x0800)
  d.set({ open: true });
  const open = readRtd(d);
  assert.equal(open >> 1, 0x7fff, 'open RTD: full scale');
  assert.equal(open & 1, 1, 'RTD LSB D0 flags the fault');
  assert.equal(d.read(7)[0], 0x80, 'full scale ≥ the POR high threshold FFFFh → D7');
  d.set({ open: false, shorted: true });
  const short = readRtd(d);
  assert.equal(short, 0x0001, 'readRtd cleared D7 first; short reads 0 and trips the low threshold');
  assert.equal(d.read(7)[0], 0x40);
  d.write(0, 0x02);
  assert.equal(d.read(7)[0], 0x00, 'D1 clears D7..D2');
  assert.equal(d.read(0)[0] & 0x02, 0, 'D1 self-clears');
});

test('max31865: fault detection cycles, the 1-shot + cycle rule and overvoltage', async () => {
  const d = await world({ temperature: 25, open: true });
  d.write(0, 0x84); // 100X010Xb automatic cycle
  assert.equal(d.read(0)[0] & 0x0c, 0x04, 'cycle running');
  d.advance(600);
  assert.equal(d.read(0)[0] & 0x0c, 0x00, 'automatic cycle self-clears to 00b');
  assert.equal(d.read(7)[0], 0x20, 'open RTD: VREFIN- > 0.85 × VBIAS → D5');
  d.write(0, 0x82);
  d.set({ open: false });
  d.write(0, 0x88); // manual cycle 1
  d.advance(200);
  assert.equal(d.read(0)[0] & 0x0c, 0x08, 'manual cycle 1 waits at 10b');
  d.write(0, 0x8c); // manual cycle 2
  d.advance(200);
  assert.equal(d.read(0)[0] & 0x0c, 0x00);
  assert.equal(d.read(7)[0], 0x00);
  d.write(0, 0x80 | 0x20 | 0x04);
  d.advance(70_000);
  assert.equal(d.state().measurements, 0, '1-shot and a fault cycle in one write: both ignored');
  assert.equal(d.read(0)[0] & 0x2c, 0);
  d.set({ overvoltage: true });
  assert.equal(d.read(7)[0], 0x04);
  const before = d.state().rtd;
  d.set({ temperature: 100 });
  readRtd(d);
  assert.equal(d.state().rtd, before, 'the ADC halts updates during an over/undervoltage fault');
  d.set({ overvoltage: false });
  d.write(0, 0x82);
  assert.equal(d.read(7)[0], 0x00);
});

test('max31865: SPI modes 0 and 2 are not accepted; VBIAS off gives no result', async () => {
  const d = await world({});
  assert.deepEqual(d.tx([0x00, 0x00, 0x00], 0).slice(1), [0xff, 0xff]);
  assert.equal(d.state().unmodeled, 1);
  assert.deepEqual(d.tx([0x03, 0x00], 3).slice(1), [0xff], 'mode 3 is a datasheet mode');
  d.write(0, 0x20);
  d.advance(60_000);
  assert.equal(d.state().unmodeled, 2, 'conversion with VBIAS off');
  assert.equal(d.state().rtd, 0);
});

/* Adafruit_SPIDevice 软件 SPI：模式 1 = SCK 高 → 写 MOSI → SCK 低 → 读 MISO；模式 3 = 写 MOSI → SCK 低 → SCK 高 → 读 MISO */
function bitBang(b, bytes, mode) {
  const idle = mode === 3 ? 1 : 0;
  b.port.driver('K', idle, null);
  b.port.driver('C', 0, null);
  const out = bytes.map((send) => {
    let reply = 0;
    for (let bit = 0x80; bit; bit >>= 1) {
      if (mode === 1) {
        b.port.driver('K', 1, null); b.port.driver('D', send & bit ? 1 : 0, null); b.port.driver('K', 0, null);
      } else {
        b.port.driver('D', send & bit ? 1 : 0, null); b.port.driver('K', 0, null); b.port.driver('K', 1, null);
      }
      if (b.port.level('Q') === 1) reply |= bit;
    }
    return reply;
  });
  b.port.driver('C', 1, null);
  return out;
}

for (const mode of [1, 3]) {
  test(`max31865: bit-banged SPI mode ${mode} writes and reads registers`, async () => {
    const b = bench();
    b.port.driver('C', 1, null);
    const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'rtd', type: 'max31865', pins: { mosi: 'D', sck: 'K', cs: 'C', miso: 'Q' }, temperature: 0, rRef: 400 }] }), port: b.port, onEvent: () => {} });
    bitBang(b, [0x83, 0xa5, 0x5a], mode);
    assert.deepEqual(bitBang(b, [0x03, 0, 0], mode).slice(1), [0xa5, 0x5a]);
    bitBang(b, [0x80, 0xa0], mode);
    b.advance(53_000);
    assert.deepEqual(bitBang(b, [0x01, 0, 0], mode).slice(1), [0x40, 0x00], '0 °C: 8192 << 1');
    assert.equal(w.report().rtd.state.unmodeled, 0);
  });
}
