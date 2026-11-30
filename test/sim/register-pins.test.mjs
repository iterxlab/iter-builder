/** Behavioral checks against the public circuit/world path; expected bytes and waveforms come from the datasheets. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(type, pins, options = {}, other = []) {
  let t = 0;
  const volts = new Map(); const events = [];
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'adc', 'i2c', 'edges'], resolve: (n) => n,
    hw: { nowUs: () => t, input() {}, adcPin: (p) => p === 'A0', analog: (p, v) => volts.set(p, v), i2cIndex: () => 0 }, buses: { i2c: 1 } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'chip', type, pins: { sda: 'SDA', scl: 'SCL', ...pins }, ...options }, ...other] }), port, onEvent: (e) => events.push(e) });
  const bus = port.i2c[0];
  return {
    port, volts, events, state: () => w.report().chip.state,
    power(on) { w.send({ device: 'chip', power: on }); w.pump(); },
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    write(address, ...bytes) { bus.start(); const ack = bus.connect(address, true); for (const b of bytes) bus.write(b); bus.stop(); return ack; },
    read(address, count, pointer) {
      if (pointer !== undefined) { bus.start(); bus.connect(address, true); bus.write(pointer); }
      bus.start(); bus.connect(address, false); const bytes = Array.from({ length: count }, (_, i) => bus.read(i + 1 < count)); bus.stop(); return bytes;
    },
  };
}

test('PCF8574 writes drive virtual nets, weak high yields to external low, reads sample pins and INT resets', async () => {
  const w = await world('pcf8574', { p0: 'net:lamp', p1: 'D2', int: 'D3' });
  w.port.wirePull('D3', 1);
  assert.equal(w.port.level('net:lamp'), 1);
  w.write(0x20, 0xfe);
  assert.equal(w.port.level('net:lamp'), 0);
  w.port.driver('D2', 0, null);
  assert.equal(w.port.level('D3'), 0, 'input change asserts open-drain INT');
  assert.deepEqual(w.read(0x20, 2), [0xfc, 0xfc], 'each byte reads the port, not a register pointer');
  assert.equal(w.port.level('D3'), 1, 'read acknowledges the change');
  w.write(0x20, 0xff, 0xfd);
  assert.equal(w.state().latch, 0xfd, 'every byte in a write transaction is a port value');
  w.port.driver('D2', null, null);
  w.port.drive('D2', 0); // Another peripheral, not the MCU, pulls this shared net low.
  w.write(0x20, 0xff);
  assert.deepEqual(w.read(0x20, 1), [0xfd], 'releasing this chip must preserve another peripheral drive');
  w.power(false);
  assert.equal(w.port.level('net:lamp'), null, 'power-off releases both strong drive and weak pull');
  assert.equal(w.write(0x20, 0), false, 'unpowered device NACKs');
  w.power(true);
  assert.equal(w.state().latch, 0xff);
});

test('MCP23017 separates output latch from sampled GPIO, honors direction/pull-up/polarity and BANK=0 sequential wrap', async () => {
  const w = await world('mcp23017', { gpa0: 'net:out', gpb0: 'D2' });
  w.write(0x20, 0x14, 1); // OLATA before IODIR: no output yet.
  assert.equal(w.port.level('net:out'), null);
  w.write(0x20, 0, 0xfe);
  assert.equal(w.port.level('net:out'), 1);
  w.write(0x20, 0x12, 0); // GPIO write aliases the output latch.
  assert.equal(w.port.level('net:out'), 0);
  assert.deepEqual(w.read(0x20, 1, 0x14), [0]);
  w.write(0x20, 0x0d, 1);
  assert.deepEqual(w.read(0x20, 1, 0x13), [1]);
  w.port.driver('D2', 0, null);
  assert.deepEqual(w.read(0x20, 1, 0x13), [0]);
  w.write(0x20, 3, 1);
  assert.deepEqual(w.read(0x20, 1, 0x13), [1], 'IPOL changes only the sampled input');
  assert.deepEqual(w.read(0x20, 2, 0x15), [0, 0xfe], 'last address wraps to IODIRA');
  w.power(false);
  assert.equal(w.port.level('net:out'), null);
  w.power(true);
  assert.deepEqual(w.read(0x20, 2, 0), [0xff, 0xff]);
});

test('PCA9685 drives phased PWM on two actual nets, full-off wins, sleep prescale and OE gate the outputs', async () => {
  const w = await world('pca9685', { out0: 'net:pwm0', out1: 'net:pwm1', oe: 'D2' });
  w.port.driver('D2', 0, null);
  w.write(0x40, 0, 0x30); // sleep + auto increment
  w.write(0x40, 0xfe, 24); // 25 MHz / 25 / 4096 = 244.140625 Hz, 1 us per count.
  w.write(0x40, 0, 0x20);
  w.advance(500); // oscillator start-up
  w.write(0x40, 6, 0, 0, 0, 4, 0, 4, 0, 8); // channel 0: [0,1024); channel 1: [1024,2048).
  const edges = [];
  w.port.onPin('net:pwm0', (v, us) => edges.push([v, us]));
  w.advance(20000);
  const rises = edges.filter(([v]) => v === 1).map(([, us]) => us);
  const firstFall = edges.find(([v, us]) => v === 0 && us > rises[0]);
  assert.ok(rises.length >= 3);
  assert.equal(rises[1] - rises[0], 4096);
  assert.equal(firstFall[1] - rises[0], 1024);
  assert.equal(w.state().frequencyHz, 244.140625);
  w.write(0x40, 0xfe, 99);
  assert.deepEqual(w.read(0x40, 1, 0xfe), [24], 'PRE_SCALE is writable only while the oscillator sleeps');
  w.write(0x40, 6, 0, 0x10, 0, 0x10);
  assert.equal(w.port.level('net:pwm0'), 0, 'full OFF has priority over full ON');
  w.write(0x40, 6, 0, 0x10, 0, 0);
  assert.equal(w.port.level('net:pwm0'), 1);
  w.port.driver('D2', 1, null);
  assert.equal(w.port.level('net:pwm0'), 0, 'OE high uses MODE2.OUTNE=00');
  w.write(0x40, 1, 6); // totem pole + OUTNE=10
  assert.equal(w.port.level('net:pwm0'), null);
  w.power(false);
  w.advance(10000);
  assert.equal(w.port.level('net:pwm1'), null, 'no scheduled edge re-drives a powered-off output');
  w.power(true);
  w.write(0x40, 0, 0x60); // Unsupported EXTCLK must not synthesize an internal clock.
  w.advance(1000);
  assert.equal(w.port.level('net:pwm0'), null);
  assert.ok(w.events.some((e) => e.kind === 'unmodeled' && /external clock/.test(e.data.reason)));
});

test('MCP4725 fast and register writes drive the ADC voltage; truncated writes and unsupported EEPROM cannot invent a value', async () => {
  const w = await world('mcp4725', { out: 'A0' }, { vdd: 3.3 });
  assert.equal(w.volts.get('A0'), 1.65, 'factory EEPROM value is midscale');
  w.write(0x62, 0x04, 0x00);
  assert.equal(w.volts.get('A0'), 0.825);
  w.write(0x62, 0x40, 0xc0, 0x00);
  assert.ok(Math.abs(w.volts.get('A0') - 2.475) < 1e-12, '3/4 of VDD, allowing only floating-point roundoff');
  assert.deepEqual(w.read(0x62, 5), [0xc0, 0xc0, 0, 8, 0]);
  w.write(0x62, 0x40, 0xff);
  assert.ok(Math.abs(w.volts.get('A0') - 2.475) < 1e-12);
  w.write(0x62, 0x60, 0x10, 0);
  assert.equal(w.state().unmodeled, 1);
  assert.ok(w.events.some((e) => e.kind === 'unmodeled' && /EEPROM/.test(e.data.reason)));
  w.write(0x62, 0x1f, 0xff); // powered-down output is resistively grounded.
  assert.equal(w.volts.get('A0'), 0);
  w.write(0x62, 0x04, 0x00);
  w.power(false);
  assert.equal(w.volts.get('A0'), 0);
  assert.equal(w.state().volts, 0, 'published voltage must follow the actual unpowered pin');
  w.power(true);
  assert.equal(w.volts.get('A0'), 1.65);
});
