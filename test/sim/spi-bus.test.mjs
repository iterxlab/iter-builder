/**
 * [INPUT]: McuPort with a fake engine, createWorld/loadCircuit, the AVR / RP2040 / ESP port SPI lookups.
 * [OUTPUT]: The SPI wiring rule: the clock line owns the bus, chip select frames the transaction, MOSI is optional
 *           (a device without it hears null), MISO is driven only when wired; MOSI on another line hears that line's level.
 * [POS]: Unit regression for sim/world/wires.mjs, world.mjs attachSpi and the engines' spiIndex(sck, mosi?).
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { spiModeOf } from '../../src/sim/engines/avr.mjs';
import { spiIndex as rp2040SpiIndex } from '../../src/sim/engines/rp2040.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const CAPS = ['gpio-out', 'gpio-in', 'edges', 'spi'];

/* 只有 SCK = 'S'、MOSI = 'M' 这一组是硬件 SPI，和 AVR 的固定引脚一样 */
function bench() {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => false, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {},
    spiIndex: (sck, mosi) => (sck === 'S' && (mosi === undefined || mosi === 'M') ? 0 : -1) };
  const port = new McuPort({ engine: 'fake', caps: CAPS, resolve: (n) => n, hw, buses: { spi: 1 } });
  port.powered = true;
  return { port, tick: (us) => { t += us; } };
}

async function world(devices) {
  const b = bench();
  const w = createWorld({ circuit: await loadCircuit({ devices }), port: b.port, onEvent: () => {} });
  return { ...b, w, state: (id) => w.report()[id].state };
}

const select = (port, cs, on) => port.driver(cs, on ? 0 : 1, null);

test('a device without MOSI hangs on the hardware bus by its clock line and answers on MISO', async () => {
  const b = await world([{ id: 'ro', type: 'spi-monitor', pins: { sck: 'S', cs: 'C', miso: 'Q' }, reply: 0x5a }]);
  const bus = b.port.spiBus('S');
  assert.ok(bus, 'the clock line alone names the hardware bus');
  select(b.port, 'C', true);
  assert.equal(bus.transfer(0x00, { duplex: true }), 0x5a);
  assert.equal(bus.transfer(0x00, { duplex: true }), 0x5a);
  select(b.port, 'C', false);
  const s = b.state('ro');
  assert.equal(s.transactions, 1);
  assert.equal(s.last.mosi, null, 'no MOSI wire: the device never sees the MCU bytes');
  assert.deepEqual(s.last.miso, [0x5a, 0x5a]);
  assert.deepEqual(s.commands, {}, 'commands are keyed by the first MOSI byte, which this device cannot see');
});

test('MISO is driven only when wired; devices with and without MOSI share one clock line', async () => {
  const b = await world([
    { id: 'rw', type: 'spi-monitor', pins: { mosi: 'M', sck: 'S', cs: 'C1' } },
    { id: 'ro', type: 'spi-monitor', pins: { sck: 'S', cs: 'C2' } },
  ]);
  const bus = b.port.spiBus('S', 'M');
  select(b.port, 'C1', true);
  assert.equal(bus.transfer(0x9f, { duplex: true }), 0xff, 'idle MISO when no device drives it');
  select(b.port, 'C1', false);
  select(b.port, 'C2', true);
  bus.transfer(0x9f, { duplex: true });
  select(b.port, 'C2', false);
  assert.deepEqual(b.state('rw').last.mosi, [0x9f]);
  assert.deepEqual(b.state('rw').commands, { '0x9f': 1 });
  assert.equal(b.state('ro').last.mosi, null);
  assert.equal(b.state('ro').transactions, 1, 'chip select alone frames the transaction');
});

test('a MOSI pin that is not the bus MOSI makes a software-only bus on the same clock line', async () => {
  const b = await world([{ id: 'x', type: 'spi-monitor', pins: { mosi: 'X', sck: 'S', cs: 'C' } }]);
  select(b.port, 'C', true);
  b.port.spiBus('S').transfer(0x12, { duplex: true });
  select(b.port, 'C', false);
  assert.equal(b.state('x').transactions, 0, 'hardware bytes on S/M never reach a device listening on X');
  /* 位翻转：上升沿采样它自己的 MOSI 脚 X */
  select(b.port, 'C', true);
  for (const bit of [1, 0, 1, 0, 0, 1, 0, 1]) { b.port.driver('X', bit, null); b.port.driver('S', 0, null); b.port.driver('S', 1, null); }
  select(b.port, 'C', false);
  assert.deepEqual(b.state('x').last.mosi, [0xa5]);
});

test('bit-banged SPI is decoded per device: no MOSI wire gives null bytes, MISO is the device pin level', async () => {
  const b = await world([{ id: 'ro', type: 'spi-monitor', pins: { sck: 'T', cs: 'C', miso: 'Q' } }]);
  b.port.wirePull('Q', 1);
  select(b.port, 'C', true);
  for (let i = 0; i < 8; i++) { b.port.driver('T', 0, null); b.port.driver('T', 1, null); }
  select(b.port, 'C', false);
  const s = b.state('ro');
  assert.equal(s.last.mosi, null);
  assert.deepEqual(s.last.miso, [0xff], 'the pulled-up MISO line read at each sampling edge');
});

test('ESP ports: the firmware MOSI pin travels with each transfer; a device wired elsewhere hears its own line', async () => {
  const hw = { nowUs: () => 0, input: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port } = createEspPort({ engine: 'x', chip: 'esp32c3', hw, write: () => {}, onConsole: () => {} });
  port.powered = true;
  const w = createWorld({
    circuit: await loadCircuit({ devices: [
      { id: 'a', type: 'spi-monitor', pins: { mosi: 'GPIO6', sck: 'GPIO4', cs: 'GPIO7' } },
      { id: 'b', type: 'spi-monitor', pins: { mosi: 'GPIO3', sck: 'GPIO4', cs: 'GPIO7' } },
      { id: 'c', type: 'spi-monitor', pins: { sck: 'GPIO4', cs: 'GPIO7' } },
    ] }),
    port, onEvent: () => {},
  });
  port.wirePull('GPIO3', 0);
  const bus = port.spiBus('GPIO4');
  assert.equal(bus, port.spiBus('GPIO4', 'GPIO3'), 'one bus per clock line, whatever MOSI a device names');
  port.driver('GPIO7', 0, null);
  bus.transfer(0x3c, { duplex: true, mosi: 'GPIO6' });
  port.driver('GPIO7', 1, null);
  const last = (id) => w.report()[id].state.last.mosi;
  assert.deepEqual(last('a'), [0x3c]);
  assert.deepEqual(last('b'), [0x00], 'GPIO3 sits low during the byte');
  assert.equal(last('c'), null);
});

test('engine SPI lookups key on the clock line and check MOSI only when it is given', () => {
  const { port } = bench();
  assert.ok(port.spiBus('S'));
  assert.ok(port.spiBus('S', 'M'));
  assert.equal(port.spiBus('S', 'X'), null);
  assert.equal(port.spiBus('M'), null, 'MOSI alone is not a bus');
  /* RP2040：GPIO n % 4 = 2 是 SPI(n >> 3 & 1) 的 SCK，MOSI（TX）是 n % 4 = 3 且同一实例 */
  assert.equal(rp2040SpiIndex('GP2'), 0);
  assert.equal(rp2040SpiIndex('GP10'), 1);
  assert.equal(rp2040SpiIndex('GP10', 'GP11'), 1);
  assert.equal(rp2040SpiIndex('GP10', 'GP3'), -1, 'TX of the other instance');
  assert.equal(rp2040SpiIndex('GP3'), -1);
});

test('AVR SPI mode is CPOL × 2 + CPHA from SPCR bits 3 and 2 (avr8js 0.21.1 spiMode swaps them)', () => {
  const config = { SPCR: 0x4c };
  const mode = (spcr) => spiModeOf({ data: { 0x4c: spcr } }, config);
  assert.deepEqual([0x50, 0x54, 0x58, 0x5c].map(mode), [0, 1, 2, 3], 'SPE | MSTR with CPHA (0x04) and CPOL (0x08)');
});
