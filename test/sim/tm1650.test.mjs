/** TM1650 against the Titan Micro V2.1 datasheet through the public circuit/world path; key codes come from the datasheet tables. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(options = {}, pins = {}) {
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'i2c'], resolve: (n) => n, hw: { nowUs: () => 0, input() {}, adcPin: () => false, analog() {}, i2cIndex: () => 0 }, buses: { i2c: 1 } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', type: 'tm1650', pins: { sda: 'SDA', scl: 'SCL', ...pins }, ...options }] }), port, onEvent() {} });
  const bus = port.i2c[0];
  return {
    port, state: () => w.report().d.state,
    send(a) { w.send({ device: 'd', ...a }); w.pump(); },
    write(address, ...bytes) { bus.start(); const ack = bus.connect(address, true); for (const b of bytes) bus.write(b); bus.stop(); return ack; },
    read(address) { bus.start(); const ack = bus.connect(address, false); const v = ack ? bus.read(false) : null; bus.stop(); return v; },
  };
}

test('tm1650: 48H sets brightness / segment mode / standby / on, 68H..6EH hold DIG1..4, glyphs and dots decode', async () => {
  const w = await world();
  assert.equal(w.state().on, false, 'power-on system parameter assumed 00H');
  w.write(0x24, 0x71); // datasheet flow chart example: level 7, 8-segment, display on
  assert.deepEqual([w.state().on, w.state().level, w.state().sevenSegment, w.state().standby], [true, 7, false, false]);
  w.write(0x24, 0x01);
  assert.equal(w.state().level, 8, 'B6..B4 = 000 is level 8');
  w.write(0x34, 0x86); w.write(0x35, 0xdb); w.write(0x36, 0xcf); w.write(0x37, 0xe6); // datasheet: shows 1.2.3.4
  assert.equal(w.state().text, '1.2.3.4.');
  w.write(0x24, 0x09);
  assert.equal(w.state().text, '1234', '7-segment mode: DP/KP is not a segment');
  assert.equal(w.state().unmodeled, 0);
  w.write(0x34, 0x06, 0x5b);
  assert.equal(w.state().unmodeled, 1, 'a second data byte is not defined');
  assert.equal(w.state().segments[1], 0xdb, 'and does not reach DIG2');
});

test('tm1650: key codes P6 / row / column, initial 2EH, KI1+KI2, no scan while off or in standby, DP/KP flag in 7-segment mode', async () => {
  const w = await world({}, { kp: 'D2' });
  assert.equal(w.read(0x27), 0x2e);
  w.send({ action: 'press', dig: 3, ki: 7 });
  assert.equal(w.read(0x27), 0x2e, 'display off: keyboard not scanned');
  w.write(0x24, 0x09); // 7-segment, on
  assert.equal(w.port.level('D2'), 1, 'flag high without a key');
  w.send({ action: 'press', dig: 3, ki: 7 });
  assert.equal(w.port.level('D2'), 0, 'flag low on a valid key');
  assert.equal(w.read(0x24), 0x76, 'DIG3 + KI7 = 76H; 49H reads the same as 4FH (0100_1XX1)');
  assert.equal(w.port.level('D2'), 1, 'reading the key code releases the flag');
  w.send({ action: 'release', dig: 3, ki: 7 });
  assert.equal(w.read(0x27), 0x36);
  w.send({ action: 'press', dig: 4, ki: '1+2' });
  assert.equal(w.read(0x27), 0x7f);
  w.send({ action: 'press', dig: 1, ki: 1 });
  assert.equal(w.read(0x27), 0x44);
  w.write(0x24, 0x0d); // standby
  w.send({ action: 'release', dig: 1, ki: 1 });
  assert.equal(w.read(0x27), 0x44, 'standby: chip stops, the code keeps its value');
  await assert.rejects(loadCircuit({ devices: [{ id: 'd', type: 'tm1650', pins: { sda: 'SDA', scl: 'SCL' } }], stimuli: [{ at: 0, device: 'd', action: 'press', dig: 5, ki: 1 }] }), { code: 'SIM_CIRCUIT_INVALID' });
});
