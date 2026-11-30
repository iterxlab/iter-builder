/** Gates block the actual transactions observed by a firmware, not just the rendered device. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

test('supply loss during an I2C transaction disconnects its target until the next address header', async () => {
  const port = new McuPort({ engine: 'test', caps: ['gpio-out', 'i2c'], resolve: (pin) => pin, hw: { nowUs: () => 0, i2cIndex: () => 0 }, buses: { i2c: 1 } });
  const circuit = await loadCircuit({ devices: [
    { id: 'downstream', type: 'i2c-regs', address: 0x52, registers: { '0x01': 0xa9 }, pins: { sda: 'A4', scl: 'A5' }, gatedBy: ['shifter'] },
    { id: 'shifter', type: 'bus-gate', pins: { supplyB: 'D3' } },
  ] });
  createWorld({ circuit, port });
  const bus = port.i2cBus('A4', 'A5');
  port.drive('D3', 1);
  assert.equal(bus.connect(0x52, true), true);
  assert.equal(bus.write(1), true);
  port.drive('D3', 0);
  port.drive('D3', 1);
  assert.equal(bus.write(2), false);
  assert.equal(bus.read(false), 0xff);
  bus.stop();
  assert.equal(bus.connect(0x52, false), true);
  assert.equal(bus.read(false), 0xa9);
  bus.stop();
});

test('gatedBy rejects nonexistent gates and non-bus targets before running firmware', async () => {
  await assert.rejects(loadCircuit({ devices: [{ id: 'bus', type: 'i2c-regs', address: 0x52, pins: { sda: 'A4', scl: 'A5' }, gatedBy: ['missing'] }] }), /unknown bus-gate/);
  await assert.rejects(loadCircuit({ devices: [{ id: 'load', type: 'led', pins: { pin: 'D3' }, gatedBy: ['missing'] }] }), /I2C or SPI device endpoint/);
});

test('UNO firmware: I2C ACK and SPI response follow the enable and each supply independently', { skip: process.env.ITERB_E2E !== '1' }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/bus_gate', import.meta.url)), fqbn: 'arduino:avr:uno', duration: '500ms',
    circuit: { devices: [
      { id: 'i2c', type: 'i2c-regs', pins: { sda: 'A4', scl: 'A5' }, address: 0x52, gatedBy: ['translator'] },
      { id: 'spi', type: 'spi-monitor', pins: { cs: 'D10', mosi: 'D11', miso: 'D12', sck: 'D13' }, reply: 0xa9, gatedBy: ['translator'] },
      { id: 'translator', type: 'bus-gate', pins: { enable: 'D4', supplyA: 'D2', supplyB: 'D3' } },
    ] },
  });
  assert.match(r.serial, /enabled=0,A9\r?\ndisabled=2,FF\r?\nrestored=0,A9\r?\nno-a=2,FF\r?\nno-b=2,FF\r?\nrails-restored=0,A9/, r.serial);
  assert.equal(r.devices.spi.state.transactions, 3);
});
