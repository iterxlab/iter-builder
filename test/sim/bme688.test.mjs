/**
 * [INPUT]: McuPort with a fake engine, createWorld/loadCircuit, the bme688 / bme688-spi devices (and bme680 for the contrast).
 * [OUTPUT]: BME688 (BST-BME688-DS000-03 Rev 1.3) differences from the BME680 without firmware: variant_id 0x01 at 0xF0, run_gas at
 *           ctrl_gas_1<5> (the BME680 bit 4 does not start a gas conversion), gas field 0 at 0x2C/0x2D, the 3.7 gas resistance formula,
 *           the representable resistance span, parallel / undefined modes counted unmodeled, and the same data over SPI.
 * [POS]: Unit regression for the bme688 chip entry in src/sim/devices/input/bme680.mjs; resistances are recomputed here with the datasheet formula.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(device) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => false, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'i2c', 'spi'], resolve: (n) => n, hw, buses: { i2c: 1, spi: 1 } });
  port.powered = true;
  port.driver('C', 1, null);
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'g', ...device }] }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const bus = port.i2c[0];
  const write = (reg, value) => { bus.start(); bus.connect(0x77, true); bus.write(reg); bus.write(value); bus.stop(); };
  const read = (reg, n) => {
    bus.start(); bus.connect(0x77, true); bus.write(reg); bus.start(); bus.connect(0x77, false);
    const out = Array.from({ length: n }, (_, i) => bus.read(i < n - 1)); bus.stop(); return out;
  };
  return { port, advance, write, read, events, state: () => w.report().g.state, send: (s) => { w.send(s); w.pump(); } };
}

/* 3.7 floating point: var1 = 262144 >> gas_range; var2 = 4096 + 3 (gas_adc - 512); R = 1e6 var1 / var2 */
const ohms = (adc, range) => (1e6 * (262144 >> range)) / (4096 + 3 * (adc - 512));
const fieldGas = (bytes) => ({ adc: (bytes[0] << 2) | (bytes[1] >> 6), valid: (bytes[1] & 0x20) !== 0, stable: (bytes[1] & 0x10) !== 0, range: bytes[1] & 0x0f });

/* Quick-start steps of section 3.2 (forced mode): 1x oversampling, heater step 0 at 100 ms, run_gas, mode 01 */
const forced = (b, runGasBit) => {
  b.write(0x72, 0x01); b.write(0x74, (1 << 5) | (1 << 2));
  b.write(0x64, 0x59); b.write(0x5a, 0x80);
  b.write(0x71, runGasBit | 0x00);
  b.write(0x74, (1 << 5) | (1 << 2) | 1);
  b.advance(200_000);
};

test('bme688: chip_id 0x61 and variant_id 0x01 at 0xF0 (5.3.2); the BME680 has no variant (reads 0)', async () => {
  const b = await world({ type: 'bme688', pins: { sda: 'A', scl: 'B' } });
  assert.deepEqual([b.read(0xd0, 1)[0], b.read(0xf0, 1)[0]], [0x61, 0x01]);
  const old = await world({ type: 'bme680', pins: { sda: 'A', scl: 'B' } });
  assert.deepEqual([old.read(0xd0, 1)[0], old.read(0xf0, 1)[0]], [0x61, 0x00]);
});

test('bme688: forced mode with run_gas<5> writes gas field 0 at 0x2C/0x2D and the 3.7 formula returns the set resistance', async () => {
  for (const gas of [1422, 5000, 100000, 2.5e6, 102.4e6]) {
    const b = await world({ type: 'bme688', pins: { sda: 'A', scl: 'B' }, gas });
    forced(b, 0x20);
    assert.equal(b.read(0x1d, 1)[0] & 0x80, 0x80, 'new_data_0');
    const g = fieldGas(b.read(0x2c, 2));
    assert.deepEqual([g.valid, g.stable], [true, true], `${gas}`);
    // one ADC step at code adc changes R by about R * 3 / var2; the closest code is within half of that
    const r = ohms(g.adc, g.range);
    assert.ok(Math.abs(r - gas) <= (gas * 3) / (4096 + 3 * (g.adc - 512)) / 2 + 1e-9, `${gas} → adc ${g.adc} range ${g.range} → ${r}`);
    assert.deepEqual(b.read(0x2a, 2), [0, 0], 'the BME680 gas address stays empty');
  }
});

test('bme688: the BME680 run_gas bit (ctrl_gas_1<4>) does not start a gas conversion; the gas span is the BME688 one', async () => {
  const b = await world({ type: 'bme688', pins: { sda: 'A', scl: 'B' } });
  forced(b, 0x10);
  assert.equal(fieldGas(b.read(0x2c, 2)).valid, false);
  assert.equal(b.state().heater.runGas, false);
  await assert.rejects(world({ type: 'bme688', pins: { sda: 'A', scl: 'B' }, gas: 1421 }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(world({ type: 'bme688', pins: { sda: 'A', scl: 'B' }, gas: 102.5e6 }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('bme688: parallel mode (10) and mode 11 do not measure and are unmodeled; gas_wait_shared is stored', async () => {
  const b = await world({ type: 'bme688', pins: { sda: 'A', scl: 'B' } });
  b.write(0x6e, 0x45);
  assert.equal(b.read(0x6e, 1)[0], 0x45);
  b.write(0x74, (1 << 5) | 2);
  b.advance(500_000);
  assert.equal(b.state().mode, 'parallel');
  assert.equal(b.state().conversions, 0);
  b.write(0x74, (1 << 5) | 3);
  assert.equal(b.state().unmodeled, 2);
  assert.deepEqual(b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.mode), [2, 3]);
});

test('bme688-spi: variant_id at 0x70 of page 0 and gas field 0 at 0x2C of page 1', async () => {
  const b = await world({ type: 'bme688-spi', pins: { mosi: 'M', sck: 'K', cs: 'C', miso: 'Q' }, gas: 50000 });
  const spi = b.port.spiBus('K');
  const xfer = (bytes) => { b.port.driver('C', 0, null); const out = bytes.map((v) => spi.transfer(v, { mode: 0, duplex: true })); b.port.driver('C', 1, null); return out; };
  assert.equal(xfer([0x80 | 0x70, 0])[1], 0x01, 'page 0 maps 0x70 to 0xF0');
  xfer([0x73, 0x10]); // spi_mem_page = 1
  xfer([0x72, 0x01]); xfer([0x64, 0x59]); xfer([0x5a, 0x80]); xfer([0x71, 0x20]); xfer([0x74, (1 << 5) | (1 << 2) | 1]);
  b.advance(200_000);
  const [, hi, lo] = xfer([0x80 | 0x2c, 0, 0]);
  const g = fieldGas([hi, lo]);
  assert.equal(g.valid, true);
  assert.ok(Math.abs(ohms(g.adc, g.range) - 50000) < 50);
});
