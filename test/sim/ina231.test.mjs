/** INA231A device description against TI SBOS644D: catalog chips, 28 V bus input, register set 00h..07h only (Table 8-3). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

test('ina231: orderable INA231A codes, bus input limited to 28 V, no ID registers, configuration resets to 4127h', async () => {
  const d = describeDevices().find((x) => x.type === 'ina231');
  assert.deepEqual(d.chips, ['INA231A', 'INA231AIYFFR', 'INA231AIYFFT', 'INA231AIYFDR', 'INA231AIYFDT']);
  assert.ok(!describeDevices().find((x) => x.type === 'ina226').chips.includes('INA231A'));
  const volts = d.setParams.find((p) => p.name === 'volts');
  assert.equal(volts.max, 28);
  const port = new McuPort({ engine: 'fake', caps: ['i2c'], resolve: (n) => n, hw: { nowUs: () => 0, input() {}, adcPin: () => false, analog() {}, i2cIndex: () => 0 }, buses: { i2c: 1 } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'part', type: 'ina231', pins: { sda: 'SDA', scl: 'SCL' } }] }), port, onEvent() {} });
  const regs = w.report().part.state.registers;
  assert.deepEqual(Object.keys(regs), ['config', 'shunt', 'bus', 'power', 'current', 'calibration', 'maskEnable', 'alertLimit']);
  assert.equal(regs.config, 0x4127);
});
