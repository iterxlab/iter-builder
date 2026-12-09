/**
 * [INPUT]: 依赖 src/sim/devices/phase5-cp3-descriptors、src/sim/devices/described/engine、
 *          src/sim/devices/described/ms5xxx、src/sim/devices/input/w25qxx、src/sim/devices/audio/amp、
 *          src/sim/devices/index（DEVICE_TYPES）与 sim/world 离线装配。
 * [OUTPUT]: Phase 5 Checkpoint 3 纯 JSON 描述符与高频芯片离线行为回归测试（compileDescriptor、JSON 往返、I2C/SPI/stream 读写、set 物理量、unmodeled=0）。
 * [POS]: iter-builder test/ 目录的 Phase 5 CP3 设备级证据。
 * [PROTOCOL]: 变更时更新此头部，然后检查 ../CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../src/sim/devices/described/engine.mjs';
import { DEVICE_TYPES } from '../src/sim/devices/index.mjs';
import {
  PHASE5_CP3_I2C_AND_DUAL_DESCRIPTORS,
  PHASE5_CP3_SPI_ONLY_DESCRIPTORS,
} from '../src/sim/devices/phase5-cp3-descriptors.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';

async function bench(devices) {
  let t = 0;
  const caps = ['gpio-out', 'gpio-in', 'timed-read', 'i2c', 'spi', 'edges'];
  const hw = {
    nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {},
    boot: () => {}, halt: () => {}, idleTo: () => {},
    i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const i2c = port.i2c[0];
  const spi = port.spiBus('S', 'M');
  const select = (on, pin = 'C') => port.driver(pin, on ? 0 : 1, null);
  select(false);
  const readN = (n) => Array.from({ length: n }, (_, i) => i2c.read(i < n - 1));
  return {
    port, events, w, i2c,
    step: (us) => {
      const end = t + us;
      while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); }
      t = end;
    },
    state: (id) => w.report()[id].state,
    send(s) { w.send(s); w.pump(); },
    write(addr, bytes) {
      i2c.start();
      const ack = i2c.connect(addr, true);
      const acks = ack ? bytes.map((b) => i2c.write(b)) : [];
      i2c.stop();
      return ack && acks.every(Boolean);
    },
    read(addr, n) {
      i2c.start();
      if (!i2c.connect(addr, false)) { i2c.stop(); return null; }
      const out = readN(n);
      i2c.stop();
      return out;
    },
    readReg(addr, reg, n) {
      i2c.start();
      if (!i2c.connect(addr, true)) { i2c.stop(); return null; }
      for (const b of [reg].flat()) if (!i2c.write(b)) { i2c.stop(); return null; }
      i2c.start();
      if (!i2c.connect(addr, false)) { i2c.stop(); return null; }
      const out = readN(n);
      i2c.stop();
      return out;
    },
    txn(bytes, mode = 0, csPin = 'C') {
      select(true, csPin);
      const back = bytes.map((b) => spi.transfer(b, { mode, duplex: true }));
      select(false, csPin);
      return back;
    },
  };
}

test('all CP3 pure-JSON descriptors compile cleanly and survive JSON round-trip', () => {
  const all = [...PHASE5_CP3_I2C_AND_DUAL_DESCRIPTORS, ...PHASE5_CP3_SPI_ONLY_DESCRIPTORS];
  assert.equal(all.length, 18);
  for (const desc of all) {
    const cloned = JSON.parse(JSON.stringify(desc));
    const { chip, problems } = compileDescriptor(cloned);
    assert.deepEqual(problems, [], `${desc.type} compileDescriptor problems`);
    assert.ok(chip);
    assert.ok(DEVICE_TYPES.has(desc.type), `${desc.type} registered in DEVICE_TYPES`);
    if (desc.spi && desc.address) {
      assert.ok(DEVICE_TYPES.has(`${desc.type}-spi`), `${desc.type}-spi registered in DEVICE_TYPES`);
    }
  }
  for (const t of ['tpl0501', 'ms5803-01ba-spi', 'ms5803-14ba-spi']) {
    assert.ok(DEVICE_TYPES.has(t), `${t} registered in DEVICE_TYPES`);
  }
});

test('mlx90614 SMBus PEC returns exact TOBJ1 code + PEC with unmodeled=0', async () => {
  const b = await bench([{ id: 'ir', type: 'mlx90614', address: 0x5a, pins: { sda: 'D', scl: 'L' }, objectTemp: 37 }]);
  const [lo, hi, pec] = b.readReg(0x5a, 0x07, 3);
  assert.equal(lo | (hi << 8), Math.round((37 + 273.15) / 0.02));
  assert.ok(pec >= 0 && pec <= 255);
  b.send({ device: 'ir', action: 'set', objectTemp: 100 });
  const [lo2, hi2] = b.readReg(0x5a, 0x07, 3);
  assert.equal(lo2 | (hi2 << 8), Math.round((100 + 273.15) / 0.02));
  assert.equal(b.state('ir').unmodeled, 0);
});

test('bmi160 and qmi8658 work over both I2C and SPI mode 0/3', async () => {
  const b = await bench([
    { id: 'bmi', type: 'bmi160', address: 0x68, pins: { sda: 'D', scl: 'L' }, az: 1 },
    { id: 'bmis', type: 'bmi160-spi', pins: { mosi: 'M', miso: 'I', sck: 'S', cs: 'C1' }, az: 1 },
    { id: 'qmi', type: 'qmi8658', address: 0x6b, pins: { sda: 'D', scl: 'L' }, az: 1 },
    { id: 'qmis', type: 'qmi8658-spi', pins: { mosi: 'M', miso: 'I', sck: 'S', cs: 'C2' }, az: 1 },
  ]);
  assert.equal(b.readReg(0x68, 0x00, 1)[0], 0xd1);
  assert.equal(b.txn([0x80, 0x00], 0, 'C1')[1], 0xd1);
  assert.equal(b.readReg(0x6b, 0x00, 1)[0], 0x05);
  assert.equal(b.txn([0x80, 0x00], 3, 'C2')[1], 0x05);

  for (const id of ['bmi', 'bmis', 'qmi', 'qmis']) {
    assert.equal(b.state(id).unmodeled, 0);
  }
});

test('sgp41, pcf8575, mcp3421, ads1110, rm3100, tsl2584, sths34pf80, si5351, sc7a20h, bma250e, pcf8563, sd3078', async () => {
  const b = await bench([
    { id: 'sgp', type: 'sgp41', address: 0x59, pins: { sda: 'D', scl: 'L' }, vocRaw: 31234, noxRaw: 14321 },
    { id: 'io16', type: 'pcf8575', address: 0x20, pins: { sda: 'D', scl: 'L', p00: 'P00', p10: 'P10' } },
    { id: 'adc1', type: 'mcp3421', address: 0x68, pins: { sda: 'D', scl: 'L' }, voltage: 1.024 },
    { id: 'adc2', type: 'ads1110', address: 0x48, pins: { sda: 'D', scl: 'L' }, voltage: 1.024 },
    { id: 'mag', type: 'rm3100', address: 0x21, pins: { sda: 'D', scl: 'L' }, mx: 40 },
    { id: 'lux', type: 'tsl2584', address: 0x39, pins: { sda: 'D', scl: 'L' }, lux: 250 },
    { id: 'irpres', type: 'sths34pf80', address: 0x5a, pins: { sda: 'D', scl: 'L' }, presence: true },
    { id: 'clk', type: 'si5351', address: 0x60, pins: { sda: 'D', scl: 'L' } },
    { id: 'acc1', type: 'sc7a20h', address: 0x19, pins: { sda: 'D', scl: 'L' }, az: 1 },
    { id: 'acc2', type: 'bma250e', address: 0x18, pins: { sda: 'D', scl: 'L' }, az: 1 },
    { id: 'rtc1', type: 'pcf8563', address: 0x51, pins: { sda: 'D', scl: 'L' }, year: 26 },
    { id: 'rtc2', type: 'sd3078', address: 0x32, pins: { sda: 'D', scl: 'L' }, temperature: 27 },
  ]);

  b.step(500);
  // SGP41 self-test 0x280E
  assert.equal(b.write(0x59, [0x28, 0x0e]), true);
  b.step(325000);
  const sgpTest = b.read(0x59, 3);
  assert.equal((sgpTest[0] << 8) | sgpTest[1], 0x0000);

  // PCF8575 write 2 bytes + read 2 bytes
  assert.equal(b.write(0x20, [0xfe, 0xff]), true);
  const [pLo, pHi] = b.read(0x20, 2);
  assert.equal(pLo & 1, 0);
  assert.equal(pHi, 0xff);

  // MCP3421 & ADS1110 stream 3-byte read
  const mcpBytes = b.read(0x68, 3);
  assert.equal(((mcpBytes[0] << 8) | mcpBytes[1]), 1024);
  const adsBytes = b.read(0x48, 3);
  assert.equal(((adsBytes[0] << 8) | adsBytes[1]), 16384);

  // IDs & registers
  assert.equal(b.readReg(0x21, 0x36, 1)[0], 0x22);
  assert.equal(b.readReg(0x39, 0x92, 1)[0], 0xb0);
  assert.equal(b.readReg(0x5a, 0x0f, 1)[0], 0xd3);
  assert.equal(b.readReg(0x19, 0x0f, 1)[0], 0x11);
  assert.equal(b.readReg(0x18, 0x00, 1)[0], 0xf9);
  assert.equal(b.readReg(0x60, 0x00, 1)[0], 0x00);
  assert.equal(b.readReg(0x51, 0x08, 1)[0], 0x26);
  assert.equal(b.readReg(0x32, 0x16, 1)[0], 27);

  for (const id of ['sgp', 'io16', 'adc1', 'adc2', 'mag', 'lux', 'irpres', 'clk', 'acc1', 'acc2', 'rtc1', 'rtc2']) {
    assert.equal(b.state(id).unmodeled, 0, `${id} unmodeled`);
  }
});

test('mt6826s, mt6835, tpl0501, ms5803-01ba-spi, w25q80, and extended audio-amp models', async () => {
  const b = await bench([
    { id: 'enc26', type: 'mt6826s', pins: { mosi: 'M', miso: 'I', sck: 'S', cs: 'C1' }, angle: 90 },
    { id: 'enc35', type: 'mt6835', pins: { mosi: 'M', miso: 'I', sck: 'S', cs: 'C2' }, angle: 180 },
    { id: 'pot', type: 'tpl0501', pins: { mosi: 'M', sck: 'S', cs: 'C3' } },
    { id: 'baro', type: 'ms5803-01ba-spi', pins: { mosi: 'M', miso: 'I', sck: 'S', cs: 'C4' }, pressure: 1013.25 },
    { id: 'flash', type: 'w25qxx', model: 'w25q80', pins: { mosi: 'M', miso: 'I', sck: 'S', cs: 'C5' } },
    { id: 'amp1', type: 'audio-amp', chip: 'tpa3116d2', pins: { sd: 'SD', mute: 'MUTE' } },
    { id: 'amp2', type: 'audio-amp', chip: 'amp8002d', pins: { sd: 'SD2' } },
  ]);

  const enc26Out = b.txn([0xa0, 0x03, 0, 0, 0], 3, 'C1');
  assert.equal(enc26Out[2], 0x40);
  const enc35Out = b.txn([0xa0, 0x03, 0, 0, 0, 0], 3, 'C2');
  assert.equal(enc35Out[2], 0x80);

  b.txn([64], 0, 'C3');
  assert.equal(b.state('pot').wiper, 64);

  const jedec = b.txn([0x9f, 0, 0, 0], 0, 'C5').slice(1);
  assert.deepEqual(jedec, [0xef, 0x40, 0x14]);

  b.txn([0x1e], 0, 'C4');
  b.step(3000);
  const prom = b.txn([0xa2, 0, 0], 0, 'C4');
  assert.equal((prom[1] << 8) | prom[2], 40127);

  b.port.driver('SD2', 1, null);
  assert.equal(b.state('amp2').shutdown, true);
  assert.equal(b.state('amp2').on, false);
  b.port.driver('SD2', 0, null);
  assert.equal(b.state('amp2').shutdown, false);
  assert.equal(b.state('amp2').on, true);
  b.port.driver('SD', 1, null);
  b.port.driver('MUTE', 0, null);
  b.step(12000);
  assert.equal(b.state('amp1').on, true);

  for (const id of ['enc26', 'enc35', 'pot', 'baro', 'flash', 'amp1', 'amp2']) {
    assert.equal(b.state(id).unmodeled, 0, `${id} unmodeled`);
  }
});
