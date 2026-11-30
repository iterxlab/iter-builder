/** Aosong DHT20 as the aht device (model dht20), against DHT20 Data Sheet V1.0: chips, 100 ms start-up, status 0x18, 80 ms conversion, CRC8, command set. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const crc8 = (bytes) => { let c = 0xff; for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x31) & 0xff : (c << 1) & 0xff; } return c; };

async function world(options) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['i2c'], resolve: (n) => n, hw: { nowUs: () => t, input() {}, adcPin: () => false, analog() {}, i2cIndex: () => 0 }, buses: { i2c: 1 } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', type: 'aht', pins: { sda: 'SDA', scl: 'SCL' }, ...options }] }), port, onEvent() {} });
  const bus = port.i2c[0];
  return {
    state: () => w.report().d.state,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    write(...bytes) { bus.start(); bus.connect(0x38, true); for (const b of bytes) bus.write(b); bus.stop(); },
    read(n) { bus.start(); bus.connect(0x38, false); const out = Array.from({ length: n }, (_, i) => bus.read(i + 1 < n)); bus.stop(); return out; },
  };
}

test('aht/dht20: catalog chipsBy model, 100 ms start-up, status & 0x18 == 0x18, 0xAC 0x33 0x00 busy for 80 ms, 7th byte CRC8, only 0xAC in the command set', async () => {
  const d = describeDevices().find((x) => x.type === 'aht');
  assert.deepEqual(d.chipsBy.values.dht20, ['DHT20']);
  assert.deepEqual(d.chipsBy.values.aht30, ['AHT30', 'DHT30'], 'DHT30 datasheet chapter 5 = AHT30 protocol and timing');
  assert.deepEqual(d.chipsBy.values.aht20, ['AHT20', 'AHT21', 'AHT21B'], 'AHT21 datasheet section 5 = AHT20 command set');
  assert.ok(d.chips.includes('DHT20') && d.chips.includes('AHT20'));
  const w = await world({ model: 'dht20', temperature: 30, humidity: 60 });
  w.advance(99_000);
  assert.equal(w.read(1)[0] & 0x80, 0x80, 'still starting before 100 ms (7.1)');
  w.advance(1_000);
  assert.equal(w.read(1)[0] & 0x98, 0x18, 'idle, calibrated, Bit4 set (7.4 step 1)');
  w.write(0xac, 0x33, 0x00);
  w.advance(79_000);
  assert.equal(w.read(1)[0] & 0x80, 0x80, 'busy during the 80 ms conversion (7.4 step 3)');
  w.advance(1_000);
  const bytes = w.read(7);
  assert.equal(bytes[0] & 0x80, 0);
  assert.equal(bytes[6], crc8(bytes.slice(0, 6)), 'CRC8 init 0xFF, 1+X4+X5+X8 (7.4 step 4)');
  const srh = (bytes[1] << 12) | (bytes[2] << 4) | (bytes[3] >> 4);
  const st = ((bytes[3] & 0x0f) << 16) | (bytes[4] << 8) | bytes[5];
  assert.equal(srh, Math.round(0.6 * 2 ** 20), 'RH = SRH / 2^20 × 100 % (8.1)');
  assert.equal(st, Math.round((30 + 50) / 200 * 2 ** 20), 'T = ST / 2^20 × 200 − 50 (8.2)');
  w.write(0xba);
  assert.equal(w.state().unmodeled, 1, 'soft reset 0xBA is not in the DHT20 datasheet');
});
