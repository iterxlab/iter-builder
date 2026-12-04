/**
 * [INPUT]: 依赖 src/sim/devices/input/touch.mjs、src/sim/devices/index.mjs 及 src/sim/world/{circuit,port,world}.mjs；不需要工具链或网络。
 * [OUTPUT]: 三大触控芯片（xpt2046、ft6236、gt911）完整离线回归：SPI 24 时钟/16 时钟流水线与位翻转读回、I2C 0x38 寄存器与低脉冲 INT、I2C 16 位大端 0x5D/0x14 寄存器与清缓冲/复位选址、标准 touch/release 动作校验与观测合同。
 * [POS]: test/ 下的 Phase 2C 触摸控制器测试套件；测试期间临时向 DEVICE_TYPES 注册新设备并在 after 中清理，不修改 src/sim/devices/index.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { DEVICE_TYPES } from '../src/sim/devices/index.mjs';
import { TOUCH_DEVICES, ft6236, gt911, xpt2046 } from '../src/sim/devices/input/touch.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'i2c', 'spi'];
const temporarilyRegistered = [];

before(() => {
  for (const def of TOUCH_DEVICES) {
    if (!DEVICE_TYPES.has(def.type)) {
      DEVICE_TYPES.set(def.type, def);
      temporarilyRegistered.push(def.type);
    }
  }
});

after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

async function bench(device, stimuli = []) {
  let t = 0;
  const hw = {
    nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {},
    boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'tp', ...device }], stimuli }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => {
    const end = t + us;
    while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); }
    t = end;
  };
  const send = (s) => { w.send({ device: 'tp', ...s }); w.pump(); };
  const pin = (name, level) => port.driver(name, level, null);
  return {
    port, w, events, advance, send, pin,
    spi: port.spiBus('SCK', 'MOSI'),
    i2c: port.i2c[0],
    state: () => w.report().tp.state,
  };
}

const i2cWrite = (bus, addr, bytes) => {
  bus.start();
  const ack = bus.connect(addr, true);
  if (!ack) { bus.stop(); return false; }
  for (const b of bytes) bus.write(b);
  bus.stop();
  return true;
};

const i2cRead = (bus, addr, regBytes, n) => {
  bus.start();
  if (!bus.connect(addr, true)) { bus.stop(); return null; }
  for (const b of regBytes) bus.write(b);
  bus.start();
  if (!bus.connect(addr, false)) { bus.stop(); return null; }
  const out = Array.from({ length: n }, (_, i) => bus.read(i < n - 1));
  bus.stop();
  return out;
};

/* ---------------- 1. XPT2046 SPI Resistive Touch ---------------- */
test('xpt2046: 24-clock and 16-clock pipelined SPI return exact 12-bit X/Y/Z1/Z2 ADC codes and drive active-low penirq', async () => {
  const b = await bench({
    type: 'xpt2046',
    pins: { mosi: 'MOSI', miso: 'MISO', sck: 'SCK', cs: 'CS', penirq: 'IRQ' },
  });
  b.pin('CS', 1);
  assert.equal(b.port.level('IRQ'), 1, 'penirq pulled high when untouched');
  assert.equal(b.state().pressed, false);

  // Standard 24-clock helper: send control byte + 2 zero bytes, extract 12-bit ((b1<<8)|b2)>>3
  const read24 = (ctrl) => {
    b.pin('CS', 0);
    b.spi.transfer(ctrl, { duplex: true });
    const hi = b.spi.transfer(0x00, { duplex: true });
    const lo = b.spi.transfer(0x00, { duplex: true });
    b.pin('CS', 1);
    return ((hi << 8) | lo) >> 3;
  };

  assert.equal(read24(0xb0), 0, 'Z1=0 while untouched');
  assert.equal(read24(0xc0), 4095, 'Z2=4095 while untouched');

  // Touch at raw 12-bit coordinates (2345, 1234) with pressure=1500
  b.send({ action: 'touch', x: 2345, y: 1234, pressure: 1500 });
  assert.equal(b.port.level('IRQ'), 0, 'penirq driven low when touched');
  assert.equal(b.state().pressed, true);
  assert.equal(b.state().penirq, true);
  assert.equal(read24(0xd0), 2345, '0xD0 -> X ADC');
  assert.equal(read24(0x90), 1234, '0x90 -> Y ADC');
  const z1 = read24(0xb0);
  const z2 = read24(0xc0);
  assert.equal(z1 + 4095 - z2, 1500, 'XPT2046 pressure invariant Z1 + 4095 - Z2 === pressure');
  assert.ok(z1 > 0 && z2 > z1 && z2 < 4095);

  // Pipelined 16-clock transfer16 sequence (Paul Stoffregen XPT2046_Touchscreen style)
  b.pin('CS', 0);
  const xfer16 = (nextCmd) => {
    const hi = b.spi.transfer(0x00, { duplex: true });
    const lo = b.spi.transfer(nextCmd, { duplex: true });
    return ((hi << 8) | lo) >> 3;
  };
  b.spi.transfer(0xb1, { duplex: true }); // start Z1 (PD0=1 disables penirq temporarily)
  assert.equal(b.port.level('IRQ'), 1, 'PD0=1 disables PENIRQ during burst');
  const pz1 = xfer16(0xc1);
  const pz2 = xfer16(0xd1);
  const px = xfer16(0x90); // PD0=0 re-enables penirq
  const py = xfer16(0x00);
  b.pin('CS', 1);
  assert.deepEqual([pz1, pz2, px, py], [z1, z2, 2345, 1234]);
  assert.equal(b.port.level('IRQ'), 0, 'PD0=0 re-enables PENIRQ');

  // 8-bit mode (MODE=1, bit 3 set)
  assert.equal(read24(0xd8), 2345 & 0xff0);

  // Release clears pressed & releases penirq
  b.send({ action: 'release' });
  assert.equal(b.state().pressed, false);
  assert.equal(b.port.level('IRQ'), 1);
  assert.equal(read24(0xb0), 0);
  assert.equal(read24(0xc0), 4095);
});

test('xpt2046: bit-banged software SPI (mode 0) shifts out identical 12-bit coordinates on MISO', async () => {
  const b = await bench({
    type: 'xpt2046',
    pins: { mosi: 'SW_MOSI', miso: 'SW_MISO', sck: 'SW_SCK', cs: 'SW_CS', penirq: 'IRQ' },
  });
  b.pin('SW_CS', 1); b.pin('SW_SCK', 0); b.pin('SW_MOSI', 0);
  b.send({ action: 'touch', x: 3001, y: 1029, pressure: 1200 });
  const bitBangByte = (tx) => {
    let rx = 0;
    for (let i = 7; i >= 0; i--) {
      b.pin('SW_MOSI', (tx >> i) & 1);
      b.pin('SW_SCK', 1);
      rx = (rx << 1) | (b.port.level('SW_MISO') === 1 ? 1 : 0);
      b.pin('SW_SCK', 0);
    }
    return rx;
  };
  b.pin('SW_CS', 0);
  bitBangByte(0xd0);
  const xHi = bitBangByte(0x00);
  const xLo = bitBangByte(0x00);
  b.pin('SW_CS', 1);
  assert.equal(((xHi << 8) | xLo) >> 3, 3001);
});

test('xpt2046: scales pixel coordinates to calibrated 12-bit ADC range and supports {pressed: true}', async () => {
  const b = await bench({
    type: 'xpt2046',
    width: 240, height: 320, xMin: 200, xMax: 3900, yMin: 300, yMax: 3800,
    pins: { mosi: 'MOSI', miso: 'MISO', sck: 'SCK', cs: 'CS' },
  });
  b.send({ action: 'touch', x: 0, y: 319 });
  assert.deepEqual([b.state().adcX, b.state().adcY], [200, 3800]);
  b.send({ action: 'release' });
  b.send({ action: 'touch', pressed: true });
  assert.equal(b.state().pressed, true);
  assert.deepEqual([b.state().x, b.state().y, b.state().adcX, b.state().adcY], [0, 319, 200, 3800]);
});

/* ---------------- 2. FT6236 I2C Capacitive Touch ---------------- */
test('ft6236: I2C 0x38 exposes chip/vendor IDs, TD_STATUS, X/Y + event flags and active-low INT pulse', async () => {
  const b = await bench({
    type: 'ft6236',
    intPulseUs: 1000,
    pins: { sda: 'SDA', scl: 'SCL', int: 'INT', rst: 'RST' },
  });
  b.pin('RST', 1);
  assert.equal(b.port.level('INT'), 1, 'INT idles high');
  assert.deepEqual(i2cRead(b.i2c, 0x38, [0xa3], 1), [0x36], 'Chip ID 0xA3 = 0x36');
  assert.deepEqual(i2cRead(b.i2c, 0x38, [0xa8], 1), [0x11], 'Vendor ID 0xA8 = 0x11');
  assert.deepEqual(i2cRead(b.i2c, 0x38, [0x02], 5), [0x00, 0xc0, 0x00, 0x00, 0x00], 'no touch initially');

  // Press down at (300, 420), pressure 200 -> event flag 00 (Press Down)
  b.send({ action: 'touch', x: 300, y: 420, pressure: 200 });
  assert.equal(b.port.level('INT'), 0, 'INT pulses low on touch');
  const down = i2cRead(b.i2c, 0x38, [0x02], 6);
  assert.equal(down[0], 1, 'TD_STATUS = 1');
  assert.equal(down[1] >> 6, 0, 'event flag = Press Down (00)');
  assert.equal(((down[1] & 0x0f) << 8) | down[2], 300, 'X = 300');
  assert.equal(((down[3] & 0x0f) << 8) | down[4], 420, 'Y = 420');
  assert.equal(down[5], 200, 'weight = 200');
  b.advance(1000);
  assert.equal(b.port.level('INT'), 1, 'INT pulse releases high after intPulseUs');

  // Move while pressed -> event flag 10 (Contact)
  b.send({ action: 'touch', x: 150, y: 260 });
  assert.equal(b.port.level('INT'), 0);
  const move = i2cRead(b.i2c, 0x38, [0x02], 5);
  assert.equal(move[1] >> 6, 2, 'event flag = Contact (10)');
  assert.equal(((move[1] & 0x0f) << 8) | move[2], 150);
  assert.equal(((move[3] & 0x0f) << 8) | move[4], 260);
  b.advance(1000);
  assert.equal(b.port.level('INT'), 1);

  // Release -> TD_STATUS=0, event flag 01 (Lift Up)
  b.send({ action: 'release' });
  const up = i2cRead(b.i2c, 0x38, [0x02], 2);
  assert.deepEqual([up[0], up[1] >> 6], [0, 1]);

  // Writable threshold register 0x80 and RST low NACK + reset
  assert.equal(i2cWrite(b.i2c, 0x38, [0x80, 40]), true);
  assert.equal(b.state().threshold, 40);
  b.pin('RST', 0);
  assert.equal(i2cRead(b.i2c, 0x38, [0xa3], 1), null, 'NACK while RST=0');
  b.pin('RST', 1);
  assert.equal(b.state().threshold, 128, 'threshold reset after RST');
});

/* ---------------- 3. GT911 I2C 16-bit Capacitive Touch ---------------- */
test('gt911: 16-bit big-endian I2C 0x5D/0x14 exposes "911" ID, 0x814E status/clear, 0x8150..0x8157 coords and RST address select', async () => {
  const b = await bench({
    type: 'gt911',
    width: 800, height: 480,
    pins: { sda: 'SDA', scl: 'SCL', int: 'INT', rst: 'RST' },
  });
  b.pin('RST', 1);
  assert.equal(b.port.level('INT'), 1);
  assert.deepEqual(i2cRead(b.i2c, 0x5d, [0x81, 0x40], 4), [0x39, 0x31, 0x31, 0x00], 'Product ID "911\\0"');
  assert.deepEqual(i2cRead(b.i2c, 0x5d, [0x81, 0x46], 4), [800 & 0xff, 800 >> 8, 480 & 0xff, 480 >> 8], 'resolution LE');
  assert.deepEqual(i2cRead(b.i2c, 0x5d, [0x81, 0x4e], 1), [0x00]);

  // Touch at (512, 300), pressure/size 64
  b.send({ action: 'touch', x: 512, y: 300, pressure: 64 });
  assert.equal(b.port.level('INT'), 0, 'INT asserted low while bufferReady=1');
  assert.deepEqual(i2cRead(b.i2c, 0x5d, [0x81, 0x4e], 1), [0x81], 'bufferStatus=1, touchCount=1');
  const pt = i2cRead(b.i2c, 0x5d, [0x81, 0x4f], 8);
  assert.equal(pt[0], 0, 'track id 0');
  assert.equal(pt[1] | (pt[2] << 8), 512, '0x8150..0x8151 X LE');
  assert.equal(pt[3] | (pt[4] << 8), 300, '0x8152..0x8153 Y LE');
  assert.equal(pt[5] | (pt[6] << 8), 64, '0x8154..0x8155 size LE');

  // Host clears buffer by writing 0x00 to 0x814E -> releases INT
  assert.equal(i2cWrite(b.i2c, 0x5d, [0x81, 0x4e, 0x00]), true);
  assert.equal(b.state().bufferReady, false);
  assert.equal(b.port.level('INT'), 1, 'INT released after clearing 0x814E');
  assert.deepEqual(i2cRead(b.i2c, 0x5d, [0x81, 0x4e], 1), [0x01]);

  // Release sets bufferReady=1 with touchCount=0
  b.send({ action: 'release' });
  assert.deepEqual(i2cRead(b.i2c, 0x5d, [0x81, 0x4e], 1), [0x80]);
  assert.equal(b.port.level('INT'), 0);
  i2cWrite(b.i2c, 0x5d, [0x81, 0x4e, 0x00]);
  assert.equal(b.port.level('INT'), 1);

  // Goodix RST rising edge address selection: drive INT=1 before RST rising -> selects 0x14
  b.pin('RST', 0);
  b.pin('INT', 1);
  assert.equal(i2cRead(b.i2c, 0x5d, [0x81, 0x40], 1), null, 'NACK while RST=0');
  b.pin('RST', 1);
  b.pin('INT', null);
  assert.equal(b.state().address, 0x14);
  assert.equal(i2cRead(b.i2c, 0x5d, [0x81, 0x40], 1), null, 'old 0x5D no longer answers');
  assert.deepEqual(i2cRead(b.i2c, 0x14, [0x81, 0x40], 4), [0x39, 0x31, 0x31, 0x00], 'answers at 0x14');
});

/* ---------------- 4. Action Validation & Observation Contract ---------------- */
test('TOUCH_DEVICES exports all 3 touch controllers with strict action validation and complete JSON observations', async () => {
  assert.deepEqual(TOUCH_DEVICES, [xpt2046, ft6236, gt911]);
  assert.deepEqual(TOUCH_DEVICES.map((d) => d.type), ['xpt2046', 'ft6236', 'gt911']);

  for (const def of TOUCH_DEVICES) {
    const pins = Object.fromEntries(def.pins.map((p) => [p, p.toUpperCase()]));
    const b = await bench({ type: def.type, pins });
    const state = b.state();
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, `${def.type} JSON state`);
    const paths = def.observations.map((o) => o.path);
    for (const key of Object.keys(state)) assert.ok(paths.includes(key), `${def.type}: missing observation "${key}"`);
    for (const { path, type } of def.observations) {
      assert.equal(typeof state[path], type, `${def.type}.${path}`);
    }

    // Valid pressed:false via touch action
    b.send({ action: 'touch', x: 10, y: 20 });
    assert.equal(b.state().pressed, true);
    b.send({ action: 'touch', pressed: false });
    assert.equal(b.state().pressed, false);

    // Invalid touch arguments rejected cleanly with SIM_CIRCUIT_INVALID
    for (const bad of [
      { action: 'touch' },
      { action: 'touch', x: 10 },
      { action: 'touch', x: -1, y: 10 },
      { action: 'touch', x: 99999, y: 10 },
      { action: 'touch', x: '10', y: 10 },
      { action: 'touch', pressed: 'yes' },
      { action: 'touch', x: 10, y: 10, pressure: -5 },
      { action: 'touch', x: 10, y: 10, pressure: 99999 },
      { action: 'touch', data: 'abc' },
      { action: 'touch', x: null, y: null },
      { action: 'touch', x: Number.NaN, y: 10 },
    ]) {
      assert.throws(() => b.send(bad), { code: 'SIM_CIRCUIT_INVALID' }, `${def.type} ${JSON.stringify(bad)}`);
    }

    // Fuzzing matrix mirroring action-args.test.mjs: every call either throws SIM_* or runs cleanly
    const fuzzKeys = ['data', 'value', 'x', 'y', 'pressure', 'pressed', 'ms', 'name'];
    const fuzzJunk = ['', null, 5, -1, 1e12, 'x', 'toString', '__proto__', true, {}, []];
    for (const action of def.actions) {
      for (const payload of [{}, ...fuzzKeys.flatMap((k) => fuzzJunk.map((v) => ({ [k]: v })))]) {
        try {
          b.send({ action, ...payload });
        } catch (err) {
          assert.match(String(err.code), /^SIM_/, `${def.type}.${action} ${JSON.stringify(payload)}: ${err.message}`);
        }
      }
    }
  }
});
