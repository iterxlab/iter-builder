/**
 * [INPUT]: 依赖 src/sim/devices/phase3-ic-pack.mjs、src/sim/devices/display/ht1621b.mjs、src/sim/devices/uart/described-engine.mjs、
 *          src/sim/devices/index.mjs 及 src/sim/world/{circuit,port,world}.mjs；不需要固件工具链或网络。
 * [OUTPUT]: Phase 3C 全量离线回归：7 颗高 ROI 芯片（tca9548a、hc165、mcp3008、pcf8591、hlw8012、bl0942、ht16k33）+ TM1621B 的真实总线/时序协议、
 *           device-description / published-outputs / action-args 契约校验、边界与异常测试。
 * [POS]: test/ 下的 Phase 3C 目录高频芯片测试套件；测试期间临时向 DEVICE_TYPES 注册新设备并在 after 中清理，不修改 src/sim/devices/index.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { ht1621b } from '../src/sim/devices/display/ht1621b.mjs';
import { DEVICE_TYPES, deviceSetParams } from '../src/sim/devices/index.mjs';
import {
  PHASE3_IC_PACK_DEVICES,
  bl0942,
  bl0942Descriptor,
  hc165,
  hlw8012,
  ht16k33,
  mcp3008,
  pcf8591,
  tca9548a,
} from '../src/sim/devices/phase3-ic-pack.mjs';
import {
  CHECKSUM_KINDS,
  compileUartDescriptor,
  computeChecksum,
  decodeField,
  encodeField,
} from '../src/sim/devices/uart/described-engine.mjs';
import { loadCircuit, normalizeStimulus } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';
import { MS, uartWorld } from './sim/uart-harness.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'i2c', 'spi', 'uart', 'adc'];
const temporarilyRegistered = [];

before(() => {
  for (const def of PHASE3_IC_PACK_DEVICES) {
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

async function bench(devices, { stimuli = [], onPinInput } = {}) {
  const list = Array.isArray(devices) ? devices : [{ id: 'd', ...devices }];
  let t = 0;
  const hw = {
    nowUs: () => t,
    input: (pin, level) => onPinInput?.(pin, level, t),
    adcPin: () => true,
    analog: () => {},
    boot: () => {},
    halt: () => {},
    idleTo: () => {},
    i2cIndex: () => 0,
    spiIndex: () => 0,
    uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  port.uart[0].feed = () => true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: list, stimuli }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => {
    const end = t + us;
    while (port.nextDueUs() <= end) {
      t = port.nextDueUs();
      port.fireDue();
    }
    t = end;
  };
  const pin = (name, level) => port.driver(name, level, null);
  const send = (s) => { w.send(s); w.pump(); };
  return {
    port,
    w,
    events,
    advance,
    pin,
    send,
    nowUs: () => t,
    i2c: port.i2c[0],
    spi: port.spiBus('SCK', 'MOSI'),
    state: (id = 'd') => w.report()[id].state,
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

const i2cRead = (bus, addr, n) => {
  bus.start();
  if (!bus.connect(addr, false)) { bus.stop(); return null; }
  const out = Array.from({ length: n }, (_, i) => bus.read(i < n - 1));
  bus.stop();
  return out;
};

const i2cWriteRead = (bus, addr, tx, n) => {
  bus.start();
  if (!bus.connect(addr, true)) { bus.stop(); return null; }
  for (const b of tx) bus.write(b);
  bus.start();
  if (!bus.connect(addr, false)) { bus.stop(); return null; }
  const out = Array.from({ length: n }, (_, i) => bus.read(i < n - 1));
  bus.stop();
  return out;
};

const monoBitAt = (frame, x, y) => {
  const stride = Math.ceil(frame.width / 8);
  const buf = Buffer.from(frame.data, 'base64');
  return (buf[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1;
};

/* ================================================================== *
 *  0. Barrel, Catalog, Published Outputs & Action Validation Contract
 * ================================================================== */

test('PHASE3_IC_PACK_DEVICES exports all 7 devices satisfying device-description and published-outputs contracts', async () => {
  assert.deepEqual(
    PHASE3_IC_PACK_DEVICES,
    [tca9548a, hc165, mcp3008, pcf8591, hlw8012, bl0942, ht16k33],
  );
  assert.deepEqual(
    PHASE3_IC_PACK_DEVICES.map((d) => d.type),
    ['tca9548a', 'hc165', 'mcp3008', 'pcf8591', 'hlw8012', 'bl0942', 'ht16k33'],
  );

  // Pure JSON descriptor & uart-described engine checks
  assert.deepEqual(JSON.parse(JSON.stringify(bl0942Descriptor)), bl0942Descriptor);
  assert.deepEqual(compileUartDescriptor(bl0942Descriptor).problems, []);
  assert.ok(CHECKSUM_KINDS.includes('invSum8'));

  const selectors = new Set(['chip', 'model', 'part']);
  for (const def of PHASE3_IC_PACK_DEVICES) {
    assert.ok(def.observations.length > 0, `${def.type}: missing observations`);
    assert.ok(Array.isArray(def.chips) && def.chips.length > 0, `${def.type}: chips missing`);

    // Action validation contract
    for (const action of def.actions ?? []) {
      if (action !== 'set') {
        assert.equal(typeof def.validate?.[action], 'function', `${def.type}.${action} must declare validate`);
      }
    }

    // chipsBy contract
    const params = def.params ?? {};
    if (def.chipsBy) {
      const spec = params[def.chipsBy.param];
      assert.equal(spec?.type, 'enum', `${def.type}: chipsBy.param must be enum`);
      assert.deepEqual(Object.keys(def.chipsBy.values), spec.values, `${def.type}: chipsBy keys match enum values`);
      assert.deepEqual(def.chips, [...new Set(Object.values(def.chipsBy.values).flat())], `${def.type}: chips is union of chipsBy`);
    } else {
      const selector = Object.keys(params).find((k) => selectors.has(k) && params[k].type === 'enum');
      assert.ok(!selector || def.chips.length <= 1, `${def.type}: needs chipsBy`);
    }

    // setParams contract
    const setSpecs = deviceSetParams(def);
    assert.equal(Object.keys(setSpecs).length > 0, (def.actions ?? []).includes('set'), `${def.type}: setParams matches actions`);
    const pins = Object.fromEntries(def.pins.map((p) => [p, p.toUpperCase()]));
    if (Object.keys(setSpecs).length > 0) {
      const args = {};
      for (const [name, p] of Object.entries(setSpecs)) {
        assert.ok(typeof p.description === 'string' && p.description.length > 0, `${def.type}.setParams.${name} description`);
        assert.ok('unit' in p, `${def.type}.setParams.${name} unit`);
        args[name] = p.default ?? p.min ?? (p.type === 'boolean' ? false : p.values?.[0]);
      }
      const circuit = await loadCircuit({ devices: [{ id: 'd', type: def.type, pins }], stimuli: [{ device: 'd', action: 'set', ...args }] });
      assert.deepEqual(circuit.stimuli[0].args, { device: 'd', action: 'set', ...args }, `${def.type}: set stimulus accepted`);
    }

    // published-outputs contract
    const pub = def.observations.filter((o) => o.published !== undefined);
    assert.ok(pub.length > 0, `${def.type}: must declare published observations`);
    assert.equal(new Set(pub.map((o) => o.published)).size, 1, `${def.type}: single published event kind`);
    for (const o of pub) {
      assert.ok(typeof o.description === 'string' && o.description.length > 20, `${def.type}.${o.path}: description > 20 chars`);
    }
    const paths = def.observations.map((o) => o.path);
    assert.equal(new Set(paths).size, paths.length, `${def.type}: unique observation paths`);

    // Instantiate in real world, verify state JSON serializability, observation types, and initial publication order & data
    const b = await bench({ type: def.type, pins });
    const st = b.state();
    assert.deepEqual(JSON.parse(JSON.stringify(st)), st, `${def.type}: state JSON serializable`);
    for (const key of Object.keys(st)) {
      assert.ok(paths.includes(key), `${def.type}: state key "${key}" missing from observations`);
    }
    for (const { path, type } of def.observations) {
      const val = path.split('.').reduce((acc, k) => acc?.[k], st);
      if (val === undefined || val === null || type === 'mixed') continue;
      assert.equal(Array.isArray(val) ? 'array' : typeof val, type, `${def.type}.${path}`);
    }

    b.advance(50 * MS);
    const kind = pub[0].published;
    const pubEvents = b.events.filter((e) => e.device === 'd' && e.kind === kind);
    assert.ok(pubEvents.length >= 1, `${def.type}: initial ${kind} event published`);
    const last = pubEvents.at(-1).data;
    assert.deepEqual(Object.keys(last), pub.map((o) => o.path), `${def.type}: published key order matches observations`);
    assert.deepEqual(last, Object.fromEntries(pub.map(({ path }) => [path, b.state()[path]])), `${def.type}: published data matches state`);

    // Deduplication: advancing with no state change emits no extra publication
    const countBefore = pubEvents.length;
    b.advance(100 * MS);
    assert.equal(b.events.filter((e) => e.device === 'd' && e.kind === kind).length, countBefore, `${def.type}: no duplicate publication`);
  }
});

/* ================================================================== *
 *  1. TCA9548A / PCA9548A — 8-Channel I2C Multiplexer
 * ================================================================== */

test('tca9548a: 0x70..0x77 write/read mask, multi-byte last-byte-wins, active-low RST and published mux state', async () => {
  await assert.rejects(loadCircuit({ devices: [{ id: 'm', type: 'tca9548a', address: 0x6f, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'm', type: 'tca9548a', address: 0x78, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });

  const b = await bench({ type: 'tca9548a', address: 0x73, pins: { sda: 'SDA', scl: 'SCL', rst: 'RST' } });
  b.pin('RST', 1);
  assert.equal(b.state().mask, 0);
  assert.deepEqual(b.state().channels, Array(8).fill(false));
  assert.equal(i2cWrite(b.i2c, 0x70, [0x01]), false, 'wrong address NACKs');

  // Single-byte write + readback
  assert.equal(i2cWrite(b.i2c, 0x73, [0x05]), true);
  assert.deepEqual(i2cRead(b.i2c, 0x73, 1), [0x05]);
  assert.deepEqual(b.state().channels, [true, false, true, false, false, false, false, false]);
  assert.equal(b.state().enabledCount, 2);

  // Multi-byte write keeps last byte (TI SCPS207G §9.5.3)
  assert.equal(i2cWrite(b.i2c, 0x73, [0x01, 0x80, 0x2a]), true);
  assert.deepEqual(i2cRead(b.i2c, 0x73, 1), [0x2a]);
  assert.deepEqual(b.state().channels, [false, true, false, true, false, true, false, false]);
  b.advance(50 * MS);
  const muxEv = b.events.filter((e) => e.device === 'd' && e.kind === 'mux').at(-1);
  assert.equal(muxEv.data.mask, 0x2a);
  assert.equal(muxEv.data.reset, false);

  // Active-low RST clears mask and causes NACK while low
  b.pin('RST', 0);
  assert.equal(b.state().mask, 0);
  assert.equal(b.state().reset, true);
  assert.equal(b.state().resets, 1);
  assert.equal(i2cWrite(b.i2c, 0x73, [0xff]), false, 'NACK while RST=0');
  assert.equal(i2cRead(b.i2c, 0x73, 1), null, 'read NACK while RST=0');

  b.pin('RST', 1);
  assert.equal(b.state().reset, false);
  assert.deepEqual(i2cRead(b.i2c, 0x73, 1), [0x00]);

  // Power cycle resets control register
  assert.equal(i2cWrite(b.i2c, 0x73, [0xff]), true);
  assert.equal(b.state().enabledCount, 8);
  b.send({ device: 'd', power: false });
  b.send({ device: 'd', power: true });
  assert.equal(b.state().mask, 0);
});

/* ================================================================== *
 *  2. 74HC165 / 74HCT165 / CD74HC165 — PISO Shift Register
 * ================================================================== */

test('hc165: async SH/LD load, d0..d7 pin override, CLK shift out, CLK INH inhibit, internal count and external SER cascade', async () => {
  const b = await bench({
    type: 'hc165',
    inputs: 0xa5, // 0b1010_0101
    pins: { shld: 'SHLD', clk: 'CLK', qh: 'QH', qhn: 'QHN', clkinh: 'INH', ser: 'SER', d0: 'D0', d7: 'D7' },
  });
  b.pin('CLK', 0);
  b.pin('INH', 0);
  b.pin('SER', 1);
  // d0=0 overrides bit0 (1->0), d7=1 keeps bit7=1 -> effective byte = 0xA4 (0b1010_0100)
  b.pin('D0', 0);
  b.pin('D7', 1);
  b.pin('SHLD', 0); // async load
  assert.equal(b.state().inputs, 0xa4);
  assert.equal(b.port.level('QH'), 1, 'D7 immediately on QH during async load');
  assert.equal(b.port.level('QHN'), 0, 'QHN is complement of QH');

  // Changing D7 while SH/LD=0 asynchronously updates QH
  b.pin('D7', 0);
  assert.equal(b.state().inputs, 0x24);
  assert.equal(b.port.level('QH'), 0);
  b.pin('D7', 1);
  assert.equal(b.port.level('QH'), 1);

  // Release SH/LD -> shift mode; changing D7 now must NOT alter shift register
  b.pin('SHLD', 1);
  b.pin('D7', 0);
  assert.equal(b.port.level('QH'), 1, 'shift register holds loaded bit after SH/LD=1');

  // CLK INH high inhibits shifting
  const clocksBefore = b.state().clocks;
  b.pin('INH', 1);
  assert.equal(b.state().inhibited, true);
  // Note: raising INH while CLK=0 clocked once via the internal CLK|CLK_INH OR gate (TI SCLS116G Table 1);
  // subsequent CLK toggles while INH=1 MUST be inhibited!
  assert.equal(b.state().clocks, clocksBefore + 1);
  b.pin('CLK', 1); b.pin('CLK', 0);
  b.pin('CLK', 1); b.pin('CLK', 0);
  assert.equal(b.state().clocks, clocksBefore + 1);

  // Reload clean 0xA4 and shift out all 8 bits MSB-first + 1 SER bit (1)
  b.pin('D7', 1);
  b.pin('INH', 0);
  b.pin('SHLD', 0);
  b.pin('SHLD', 1);
  const bits = [];
  for (let i = 0; i < 9; i++) {
    bits.push(b.port.level('QH'));
    b.pin('CLK', 1);
    b.pin('CLK', 0);
  }
  assert.deepEqual(bits, [1, 0, 1, 0, 0, 1, 0, 0, 1], '0xA4 MSB-first followed by SER=1');

  // Multi-chip internal cascade (count = 2) with set({ chip, inputs })
  const chain = await bench({
    type: 'hc165',
    count: 2,
    inputs: 0xb2,
    pins: { shld: 'SHLD', clk: 'CLK', qh: 'QH', ser: 'SER' },
  });
  chain.pin('CLK', 0);
  chain.pin('SER', 0);
  chain.send({ device: 'd', action: 'set', chip: 1, inputs: 0x4d });
  assert.throws(() => chain.send({ device: 'd', action: 'set', chip: 2, inputs: 0 }), { code: 'SIM_CIRCUIT_INVALID' });
  chain.pin('SHLD', 0);
  chain.pin('SHLD', 1);
  const readByte = () => {
    let val = 0;
    for (let i = 0; i < 8; i++) {
      val = (val << 1) | (chain.port.level('QH') === 1 ? 1 : 0);
      chain.pin('CLK', 1);
      chain.pin('CLK', 0);
    }
    return val;
  };
  assert.deepEqual([readByte(), readByte()], [0xb2, 0x4d]);

  // Two separate hc165 chips daisy-chained via chip1.qh -> chip0.ser on a shared clock (reversed registration order tests setup-time tracking)
  const ext = await bench([
    { id: 'c1', type: 'hc165', inputs: 0x5a, pins: { shld: 'SHLD', clk: 'CLK', qh: 'LINK' } },
    { id: 'c0', type: 'hc165', inputs: 0xc3, pins: { shld: 'SHLD', clk: 'CLK', qh: 'QH_MCU', ser: 'LINK' } },
  ]);
  ext.pin('CLK', 0);
  ext.pin('SHLD', 0);
  ext.pin('SHLD', 1);
  const readExt = () => {
    let val = 0;
    for (let i = 0; i < 8; i++) {
      val = (val << 1) | (ext.port.level('QH_MCU') === 1 ? 1 : 0);
      ext.pin('CLK', 1);
      ext.pin('CLK', 0);
    }
    return val;
  };
  assert.deepEqual([readExt(), readExt()], [0xc3, 0x5a]);
});

/* ================================================================== *
 *  3. MCP3008 / MCP3004 / MCP3208 / MCP3204 — SPI 10/12-bit ADC
 * ================================================================== */

test('mcp3008: 10-bit MCP3008/3004 and 12-bit MCP3208/3204 SPI framing, differential mode, LSB repeat, bit-bang & mode checks', async () => {
  // 1) MCP3008 10-bit hardware SPI (DS21295D Fig. 6-1)
  const b10 = await bench({
    type: 'mcp3008',
    chip: 'mcp3008',
    vref: 3.3,
    ch0: 0,
    ch1: 1.65,
    ch2: 2.475,
    ch3: 0.825,
    ch7: 3.3,
    pins: { mosi: 'MOSI', miso: 'MISO', sck: 'SCK', cs: 'CS' },
  });
  b10.pin('CS', 1);
  const read10 = (sgl, ch, mode = 0) => {
    b10.pin('CS', 0);
    const b0 = b10.spi.transfer(0x01, { mode, duplex: true });
    const b1 = b10.spi.transfer(((sgl ? 1 : 0) << 7) | ((ch & 7) << 4), { mode, duplex: true });
    const b2 = b10.spi.transfer(0x00, { mode, duplex: true });
    b10.pin('CS', 1);
    assert.equal(b0, 0x00, 'leading byte MISO = 0');
    assert.equal(b1 & 0x04, 0x00, 'Null bit (bit 2 of Byte 1) is 0');
    return ((b1 & 0x03) << 8) | b2;
  };
  assert.equal(read10(1, 0), 0);
  assert.equal(read10(1, 1), 512);
  assert.equal(read10(1, 7), 1023);
  // Pseudo-differential CH2 - CH3 = 1.65V -> 512; CH3 - CH2 < 0 -> 0
  assert.equal(read10(0, 2), 512);
  assert.equal(b10.state().lastDifferential, true);
  assert.equal(read10(0, 3), 0);

  // Mode 3 supported cleanly; Mode 1 flagged as unmodeled
  assert.equal(read10(1, 2, 3), 768);
  assert.equal(b10.state().unmodeled, 0);
  read10(1, 2, 1);
  assert.equal(b10.state().unmodeled, 1);

  // Dynamic set + LSB-first repeat after B0 (DS21295D §5.0)
  b10.send({ device: 'd', action: 'set', ch1: 2.64 }); // 2.64 / 3.3 * 1024 = 819.2 -> 819 = 0b11_0011_0011
  b10.pin('CS', 0);
  b10.spi.transfer(0x01, { mode: 0, duplex: true });
  const r1 = b10.spi.transfer(0x90, { mode: 0, duplex: true });
  const r2 = b10.spi.transfer(0x00, { mode: 0, duplex: true });
  const r3 = b10.spi.transfer(0x00, { mode: 0, duplex: true }); // B1..B8 repeated LSB-first
  b10.pin('CS', 1);
  assert.equal(((r1 & 0x03) << 8) | r2, 819);
  // 819 = 0b11_0011_0011 -> B1..B8 = 1,0,0,1,1,0,0,1 = 0b1001_1001 = 0x99
  assert.equal(r3, 0x99, 'DS21295D §5.0 LSB-first repeat B1..B8');

  // 2) MCP3004 4-channel ignores D2 (ch5 -> ch1)
  const b3004 = await bench({
    type: 'mcp3008',
    chip: 'mcp3004',
    vref: 4.096,
    ch1: 1.0,
    ch5: 3.0,
    pins: { mosi: 'MOSI', miso: 'MISO', sck: 'SCK', cs: 'CS' },
  });
  b3004.pin('CS', 0);
  b3004.spi.transfer(0x01, { mode: 0, duplex: true });
  const m4b1 = b3004.spi.transfer(0xd0, { mode: 0, duplex: true }); // SGL=1, ch=5 -> D2 ignored -> ch1
  const m4b2 = b3004.spi.transfer(0x00, { mode: 0, duplex: true });
  b3004.pin('CS', 1);
  assert.equal(((m4b1 & 0x03) << 8) | m4b2, 250);
  assert.equal(b3004.state().lastChannel, 1);

  // 3) MCP3208 12-bit hardware SPI (DS21298E Fig. 6-1)
  const b12 = await bench({
    type: 'mcp3008',
    chip: 'mcp3208',
    vref: 4.096,
    ch0: 0,
    ch3: 2.048,
    ch7: 4.096,
    pins: { mosi: 'MOSI', miso: 'MISO', sck: 'SCK', cs: 'CS' },
  });
  const read12 = (sgl, ch) => {
    b12.pin('CS', 0);
    const b0 = b12.spi.transfer(0x04 | ((sgl ? 1 : 0) << 1) | ((ch >> 2) & 1), { mode: 0, duplex: true });
    const b1 = b12.spi.transfer((ch & 3) << 6, { mode: 0, duplex: true });
    const b2 = b12.spi.transfer(0x00, { mode: 0, duplex: true });
    b12.pin('CS', 1);
    assert.equal(b0, 0x00);
    assert.equal(b1 & 0x10, 0x00, 'Null bit (bit 4 of Byte 1) is 0');
    return ((b1 & 0x0f) << 8) | b2;
  };
  assert.equal(read12(1, 0), 0);
  assert.equal(read12(1, 3), 2048);
  assert.equal(read12(1, 7), 4095);

  // 4) MCP3204 12-bit 4-ch via bit-banged software SPI (Mode 0)
  const sw = await bench({
    type: 'mcp3008',
    chip: 'mcp3204',
    vref: 4.096,
    ch2: 3.072, // 3072
    pins: { mosi: 'SW_MOSI', miso: 'SW_MISO', sck: 'SW_SCK', cs: 'SW_CS' },
  });
  sw.pin('SW_CS', 1); sw.pin('SW_SCK', 0); sw.pin('SW_MOSI', 0);
  const bitBang = (tx) => {
    let rx = 0;
    for (let i = 7; i >= 0; i--) {
      sw.pin('SW_MOSI', (tx >> i) & 1);
      sw.pin('SW_SCK', 1);
      rx = (rx << 1) | (sw.port.level('SW_MISO') === 1 ? 1 : 0);
      sw.pin('SW_SCK', 0);
    }
    return rx;
  };
  sw.pin('SW_CS', 0);
  bitBang(0x06); // Start=1, SGL=1, D2=0
  const sb1 = bitBang(0x80); // D1=1, D0=0 -> ch2
  const sb2 = bitBang(0x00);
  sw.pin('SW_CS', 1);
  assert.equal(((sb1 & 0x0f) << 8) | sb2, 3072);
  assert.equal(sw.port.level('SW_MISO'), null, 'MISO released Hi-Z when CS goes high');
});

/* ================================================================== *
 *  4. PCF8591 — I2C 8-bit 4-ch ADC + 1-ch DAC (NXP Rev. 7)
 * ================================================================== */

test('pcf8591: POR 0x80 pipeline lag, channel-switch lag, auto-increment, differential modes and DAC aout voltage', async () => {
  await assert.rejects(loadCircuit({ devices: [{ id: 'p', type: 'pcf8591', address: 0x47, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'p', type: 'pcf8591', address: 0x50, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });

  const b = await bench({
    type: 'pcf8591',
    address: 0x48,
    vref: 2.56, // 10 mV / LSB -> exact integers!
    ain0: 0.50, // 50
    ain1: 1.00, // 100
    ain2: 1.50, // 150
    ain3: 2.00, // 200
    pins: { sda: 'SDA', scl: 'SCL', aout: 'AOUT' },
  });

  // First byte after POR is ALWAYS 0x80 (Rev. 7 §8.4); writing control=0x01 selects AIN1 without triggering conversion
  assert.equal(i2cWrite(b.i2c, 0x48, [0x01]), true);
  assert.deepEqual(i2cRead(b.i2c, 0x48, 2), [0x80, 100], 'first byte = 0x80 POR lag, second byte = AIN1 (100)');

  // Channel switch lag: switch to AIN3, first byte read is stale AIN1 (100), second byte is fresh AIN3 (200)
  assert.equal(i2cWrite(b.i2c, 0x48, [0x03]), true);
  assert.deepEqual(i2cRead(b.i2c, 0x48, 1), [100], 'separate 1-byte read returns previous channel (100)');
  assert.deepEqual(i2cRead(b.i2c, 0x48, 1), [200], 'second 1-byte read returns newly converted AIN3 (200)');

  // Auto-increment mode (0x04: mode 0, auto-inc=1, ch=0): 5-byte read returns [stale(200), 50, 100, 150, 200]
  assert.equal(i2cWrite(b.i2c, 0x48, [0x04]), true);
  assert.deepEqual(i2cRead(b.i2c, 0x48, 5), [200, 50, 100, 150, 200]);

  // Differential mode 3 (2 diff channels: ch0 = AIN0-AIN1 = -0.50V -> -50 = 0xCE, ch1 = AIN2-AIN3 = -0.50V -> -50)
  b.send({ device: 'd', action: 'set', ain0: 1.50, ain1: 1.00, ain2: 0.50, ain3: 1.00 }); // +50, -50
  assert.equal(i2cWrite(b.i2c, 0x48, [0x34]), true); // mode=3 (0b11<<4), auto-inc=1, ch=0
  const diff = i2cRead(b.i2c, 0x48, 4);
  assert.equal(diff[1], 50, 'AIN0 - AIN1 = +0.50V -> +50');
  assert.equal(diff[2], (-50) & 0xff, 'AIN2 - AIN3 = -0.50V -> -50 (0xCE two\'s complement)');
  assert.equal(diff[3], 50, 'auto-increment wraps mod 2 in mode 3');

  // DAC output enable (bit 6 = 1) + DAC data byte
  assert.equal(i2cWrite(b.i2c, 0x48, [0x40, 128]), true);
  assert.equal(b.state().dacEnabled, true);
  assert.equal(b.state().dacCode, 128);
  assert.equal(b.state().aout, 1.28);
  // Multi-byte DAC write latches last byte
  assert.equal(i2cWrite(b.i2c, 0x48, [0x40, 10, 200]), true);
  assert.equal(b.state().dacCode, 200);
  assert.equal(b.state().aout, 2.0);
  b.advance(50 * MS);
  const convEv = b.events.filter((e) => e.device === 'd' && e.kind === 'converter').at(-1);
  assert.equal(convEv.data.aout, 2.0);
  assert.equal(convEv.data.dacEnabled, true);

  // Disabling DAC puts AOUT in three-state (aout=0, dacEnabled=false)
  assert.equal(i2cWrite(b.i2c, 0x48, [0x00]), true);
  assert.equal(b.state().dacEnabled, false);
  assert.equal(b.state().aout, 0);

  // Power cycle restores POR 0x80 lag byte
  b.send({ device: 'd', power: false });
  b.send({ device: 'd', power: true });
  assert.deepEqual(i2cRead(b.i2c, 0x48, 1), [0x80]);
});

/* ================================================================== *
 *  5. HLW8012 / BL0937 — AC Pulse-Frequency Power Meter IC
 * ================================================================== */

test('hlw8012: HLW8012 and BL0937 drive exact linear square waves on CF and SEL-multiplexed CF1', async () => {
  const edges = { CF: [], CF1: [] };
  const b = await bench(
    {
      type: 'hlw8012',
      chip: 'hlw8012',
      voltage: 220,
      current: 2.0,
      activePower: 440,
      pins: { cf: 'CF', cf1: 'CF1', sel: 'SEL' },
    },
    { onPinInput: (pin, level, us) => { if (edges[pin]) edges[pin].push([us, level]); } },
  );

  // SEL=1 -> CF1 outputs voltage frequency
  b.pin('SEL', 1);
  assert.equal(b.state().cf1Mode, 'voltage');
  const expectedCfHz = 440 * 0.001 * (1000 / 2_351_000) * ((48 * 3_579_545) / (128 * 2.43 * 2.43));
  const expectedVHz = 220 * (1000 / 2_351_000) * ((2 * 3_579_545) / (512 * 2.43));
  const expectedIHz = 2.0 * 0.001 * ((24 * 3_579_545) / (512 * 2.43));
  assert.ok(Math.abs(b.state().cfHz - expectedCfHz) < 1e-4);
  assert.ok(Math.abs(b.state().cf1Hz - expectedVHz) < 1e-4);

  // Measure actual edge widths over 100 ms
  edges.CF.length = 0;
  edges.CF1.length = 0;
  b.advance(100 * MS);
  assert.ok(edges.CF.length >= 6, `CF produced ${edges.CF.length} edges`);
  assert.ok(edges.CF1.length >= 90, `CF1 (voltage) produced ${edges.CF1.length} edges`);
  const cfHalf = 500_000 / expectedCfHz;
  const vHalf = 500_000 / expectedVHz;
  for (let i = 1; i < edges.CF.length; i++) {
    assert.ok(Math.abs((edges.CF[i][0] - edges.CF[i - 1][0]) - cfHalf) < 1e-4, 'exact CF half-period');
  }
  for (let i = 1; i < edges.CF1.length; i++) {
    assert.ok(Math.abs((edges.CF1[i][0] - edges.CF1[i - 1][0]) - vHalf) < 1e-4, 'exact CF1 voltage half-period');
  }

  // SEL=0 -> CF1 switches to current frequency
  b.pin('SEL', 0);
  assert.equal(b.state().cf1Mode, 'current');
  assert.ok(Math.abs(b.state().cf1Hz - expectedIHz) < 1e-4);
  edges.CF1.length = 0;
  b.advance(100 * MS);
  const iHalf = 500_000 / expectedIHz;
  assert.ok(edges.CF1.length >= 20);
  for (let i = 1; i < edges.CF1.length; i++) {
    assert.ok(Math.abs((edges.CF1[i][0] - edges.CF1[i - 1][0]) - iHalf) < 1e-4, 'exact CF1 current half-period');
  }

  // Linearity & zero stop
  b.send({ device: 'd', action: 'set', activePower: 880, current: 4.0 });
  assert.ok(Math.abs(b.state().cfHz - expectedCfHz * 2) < 1e-3, 'CF strictly linear in activePower');
  assert.ok(Math.abs(b.state().cf1Hz - expectedIHz * 2) < 1e-3, 'CF1 strictly linear in current');
  b.send({ device: 'd', action: 'set', activePower: 0, current: 0 });
  assert.equal(b.state().cfHz, 0);
  assert.equal(b.state().cf1Hz, 0);

  // BL0937 chip variant uses BL0937 Rev. 1.02 constants (Vref=1.218 V, fosc=2 MHz)
  const bl = await bench({
    type: 'hlw8012',
    chip: 'bl0937',
    voltage: 220,
    current: 1.5,
    activePower: 330,
    pins: { cf: 'CF', cf1: 'CF1', sel: 'SEL' },
  });
  bl.pin('SEL', 1);
  const blCf = 330 * 0.001 * (1000 / 2_351_000) * (1_721_506 / (1.218 * 1.218));
  const blV = 220 * (1000 / 2_351_000) * (15_397 / 1.218);
  assert.ok(Math.abs(bl.state().cfHz - blCf) < 1e-4);
  assert.ok(Math.abs(bl.state().cf1Hz - blV) < 1e-4);
});

/* ================================================================== *
 *  6. BL0942 — Calibration-Free UART Energy Meter (uart/described)
 * ================================================================== */

test('bl0942: 24-bit LE + invSum8 primitives, 0x58 0xAA 23-byte packet, signed WATT, single registers & published meter telemetry', async () => {
  // Engine primitive verification (u24le, i24le, invSum8)
  assert.deepEqual(encodeField(0x3551d3, { type: 'u24le' }), [0xd3, 0x51, 0x35]);
  assert.equal(decodeField([0xd3, 0x51, 0x35], 0, { type: 'u24le' }), 0x3551d3);
  assert.deepEqual(encodeField(-62334, { type: 'i24le' }), [0x82, 0x0c, 0xff]);
  assert.equal(decodeField([0x82, 0x0c, 0xff], 0, { type: 'i24le' }), -62334);
  assert.deepEqual(computeChecksum('invSum8', [0x55, 0x01, 0x02], 0x58), [(~(0x58 + 0x55 + 0x01 + 0x02)) & 0xff]);

  const h = await uartWorld([{
    id: 'm',
    type: 'bl0942',
    pins: { tx: 'TX', rx: 'RX' },
    voltage: 220.5,
    current: 2.5,
    activePower: 551.25,
    energy: 12.5,
  }]);
  assert.equal(h.state('m').baud, 4800);

  // Full 23-byte electrical parameter packet: 0x58 0xAA
  h.send([0x58, 0xaa]);
  h.advance(80 * MS);
  const pkt = h.take();
  assert.equal(pkt.length, 23, 'BL0942 full packet is 23 bytes');
  assert.equal(pkt[0], 0x55, 'packet header = 0x55');
  assert.deepEqual([pkt[22]], computeChecksum('invSum8', pkt.slice(0, 22), 0x58), 'BL0942 ~(0x58 + sum) checksum');

  // Decode 24-bit LE registers using BL0942 datasheet reference constants (Vref=1.218V, RL=1mΩ, R2=1950kΩ, R1=510Ω)
  const iRmsRaw = decodeField(pkt, 1, { type: 'u24le' });
  const vRmsRaw = decodeField(pkt, 4, { type: 'u24le' });
  const iFastRaw = decodeField(pkt, 7, { type: 'u24le' });
  const wattRaw = decodeField(pkt, 10, { type: 'i24le' });
  const cfCntRaw = decodeField(pkt, 13, { type: 'u24le' });
  const freqRaw = decodeField(pkt, 16, { type: 'u16le' });
  assert.equal(iRmsRaw, iFastRaw);
  assert.ok(vRmsRaw > 65535, 'V_RMS at 220.5V genuinely uses 24-bit width (> 65535)');
  assert.ok(Math.abs((iRmsRaw * 1.218) / 305978 - 2.5) < 1e-4, 'I_RMS decodes to 2.5 A');
  assert.ok(Math.abs((vRmsRaw * 1.218 * 1950.51) / (73989 * 510) - 220.5) < 1e-3, 'V_RMS decodes to 220.5 V');
  assert.ok(Math.abs((wattRaw * 1.218 * 1.218 * 1950.51) / (3537 * 510) - 551.25) < 1e-2, 'WATT decodes to 551.25 W');
  assert.ok(Math.abs((cfCntRaw * 1638.4 * 256 * 1.218 * 1.218 * 1950.51) / (3_600_000 * 3537 * 510) - 12.5) < 1e-3, 'CF_CNT decodes to 12.5 kWh');
  assert.equal(freqRaw, 20000, 'FREQ = 0x4E20 (50 Hz)');
  assert.deepEqual(pkt.slice(18, 22), [0, 0, 0, 0]);

  // Negative signed active power (reverse export) + single-register read 0x58 0x06 (WATT)
  h.act({ device: 'm', action: 'set', activePower: -100 });
  h.send([0x58, 0x06]);
  h.advance(40 * MS);
  const wReg = h.take();
  assert.equal(wReg.length, 4, 'single register read returns 3 data bytes + checksum');
  assert.deepEqual([wReg[3]], computeChecksum('invSum8', wReg.slice(0, 3), (0x58 + 0x06) & 0xff));
  const negWatt = decodeField(wReg, 0, { type: 'i24le' });
  assert.ok(negWatt < 0);
  assert.ok(Math.abs((negWatt * 1.218 * 1.218 * 1950.51) / (3537 * 510) - (-100)) < 1e-2);

  // Unknown register command counted as unmodeled
  h.send([0x58, 0xfe]);
  h.advance(20 * MS);
  assert.equal(h.state('m').unmodeled, 1);

  // Published telemetry matches state
  h.advance(50 * MS);
  const pub = h.events.filter((e) => e.device === 'm' && e.kind === 'meter').at(-1);
  assert.deepEqual(pub.data, { voltage: 220.5, current: 2.5, activePower: -100, energy: 12.5, reads: 2 });
});

/* ================================================================== *
 *  7. HT16K33 — 16x8 I2C LED Matrix Driver + HT1621B/TM1621B Regression
 * ================================================================== */

test('ht16k33: oscillator 0x20/0x21, display/blink 0x80..0x87, dimming 0xE0..0xEF, 16-byte auto-inc RAM R/W, frame digest & published display', async () => {
  await assert.rejects(loadCircuit({ devices: [{ id: 'led', type: 'ht16k33', address: 0x6f, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'led', type: 'ht16k33', address: 0x78, pins: { sda: 'SDA', scl: 'SCL' } }] }), { code: 'SIM_CIRCUIT_INVALID' });

  const b = await bench({ type: 'ht16k33', address: 0x70, pins: { sda: 'SDA', scl: 'SCL' } });
  // POR defaults per Holtek Rev. 1.20
  assert.deepEqual([b.state().oscillatorOn, b.state().displayOn, b.state().on, b.state().blinkHz, b.state().brightness, b.state().litPixels],
    [false, false, false, 0, 15, 0]);
  const emptySha = b.state().frameSha256;
  assert.equal(emptySha, b.state().frame.sha256);
  assert.deepEqual([b.state().frame.format, b.state().frame.width, b.state().frame.height], ['mono1-msb-rows', 16, 8]);

  // Display ON without oscillator ON keeps LEDs off
  assert.equal(i2cWrite(b.i2c, 0x70, [0x81]), true);
  assert.deepEqual([b.state().oscillatorOn, b.state().displayOn, b.state().on], [false, true, false]);

  // Turn system oscillator ON (0x21), set blink rates (0x83=2Hz, 0x85=1Hz, 0x87=0.5Hz) and dimming (0xE5=5)
  assert.equal(i2cWrite(b.i2c, 0x70, [0x21]), true);
  assert.equal(b.state().on, true);
  assert.equal(i2cWrite(b.i2c, 0x70, [0x83]), true);
  assert.equal(b.state().blinkHz, 2);
  assert.equal(i2cWrite(b.i2c, 0x70, [0x85]), true);
  assert.equal(b.state().blinkHz, 1);
  assert.equal(i2cWrite(b.i2c, 0x70, [0x87]), true);
  assert.equal(b.state().blinkHz, 0.5);
  assert.equal(i2cWrite(b.i2c, 0x70, [0xe5]), true);
  assert.equal(b.state().brightness, 5);

  // Auto-increment RAM write + wraparound from 0x0E -> 0x0F -> 0x00
  // Row 7 (COM7): bytes 0x0E=0x00, 0x0F=0x80 (pixel x=15, y=7); wraps to 0x00=0x81 (pixels x=0 and x=7, y=0)
  assert.equal(i2cWrite(b.i2c, 0x70, [0x0e, 0x00, 0x80, 0x81]), true);
  assert.equal(i2cWrite(b.i2c, 0x70, [0x01, 0x01]), true); // pixel x=8, y=0

  // I2C readback from address 0x00 verifies RAM contents and auto-increment
  const readBack = i2cWriteRead(b.i2c, 0x70, [0x00], 16);
  assert.equal(readBack[0], 0x81);
  assert.equal(readBack[1], 0x01);
  assert.equal(readBack[15], 0x80);

  const st = b.state();
  assert.equal(st.litPixels, 4);
  assert.notEqual(st.frameSha256, emptySha);
  assert.equal(st.frameSha256, st.frame.sha256);
  assert.equal(monoBitAt(st.frame, 0, 0), 1);
  assert.equal(monoBitAt(st.frame, 7, 0), 1);
  assert.equal(monoBitAt(st.frame, 8, 0), 1);
  assert.equal(monoBitAt(st.frame, 15, 7), 1);
  assert.equal(monoBitAt(st.frame, 1, 0), 0);

  // Frame cache isolation
  const sha = st.frame.sha256;
  st.frame.sha256 = 'mutated';
  st.ram[0] = 0;
  assert.equal(b.state().frame.sha256, sha);
  assert.equal(b.state().ram[0], 0x81);

  // Unknown command increments unmodeled
  assert.equal(i2cWrite(b.i2c, 0x70, [0xd9]), true);
  assert.equal(b.state().unmodeled, 1);

  // Published display event reflects state
  b.advance(50 * MS);
  const dispEv = b.events.filter((e) => e.device === 'd' && e.kind === 'display').at(-1);
  assert.deepEqual(dispEv.data, {
    oscillatorOn: true,
    displayOn: true,
    on: true,
    blinkHz: 0.5,
    brightness: 5,
    litPixels: 4,
    frameSha256: sha,
  });

  // Standby (0x20) turns display output off while retaining RAM
  assert.equal(i2cWrite(b.i2c, 0x70, [0x20]), true);
  assert.deepEqual([b.state().oscillatorOn, b.state().on, b.state().litPixels], [false, false, 4]);

  // Power cycle resets RAM and control registers
  b.send({ device: 'd', power: false });
  b.send({ device: 'd', power: true });
  assert.deepEqual([b.state().oscillatorOn, b.state().brightness, b.state().litPixels], [false, 15, 0]);
});

test('ht1621b: exports TM1621B chip alias and processes standard 3-wire commands/RAM frames', async () => {
  assert.ok(ht1621b.chips.includes('TM1621B'), 'ht1621b.chips includes TM1621B');
  const b = await bench({ type: 'ht1621b', pins: { cs: 'CS', wr: 'WR', data: 'DATA' } });
  b.pin('CS', 1); b.pin('WR', 1);
  const sendBits = (bits) => {
    for (const bit of bits) {
      b.pin('WR', 0);
      b.pin('DATA', Number(bit));
      b.pin('WR', 1);
    }
  };
  b.pin('CS', 0);
  sendBits('100' + '000000010' + '000000110'); // SYS EN + LCD ON
  b.pin('CS', 1);
  b.pin('CS', 0);
  sendBits('101' + '000000' + '1010'); // SEG0 = 0b0101 = 5 (COM0 first)
  b.pin('CS', 1);
  assert.equal(b.state().on, true);
  assert.equal(b.state().ram[0], 5);
  assert.equal(b.state().litSegments, 2);
});

/* ================================================================== *
 *  8. Edge Cases & Input Rejection Coverage Across All 7 Devices
 * ================================================================== */

test('edge cases: setParams out-of-range rejections, pcf8591 modes 1/2, mcp3008 alt start-bit, bl0942 single regs, ht16k33 key/int', async () => {
  // Out-of-range set rejections across all settable Phase 3C devices
  const rejects = [
    [{ id: 'd', type: 'hc165', pins: { shld: 'S', clk: 'C', qh: 'Q' } }, { device: 'd', action: 'set', inputs: 256 }],
    [{ id: 'd', type: 'hc165', pins: { shld: 'S', clk: 'C', qh: 'Q' } }, { device: 'd', action: 'set', inputs: '10' }],
    [{ id: 'd', type: 'mcp3008', pins: { mosi: 'M', sck: 'S', cs: 'C' } }, { device: 'd', action: 'set', vref: 0.1 }],
    [{ id: 'd', type: 'mcp3008', pins: { mosi: 'M', sck: 'S', cs: 'C' } }, { device: 'd', action: 'set', ch0: 6.0 }],
    [{ id: 'd', type: 'pcf8591', pins: { sda: 'A', scl: 'B' } }, { device: 'd', action: 'set', ain3: -0.1 }],
    [{ id: 'd', type: 'hlw8012', pins: { cf: 'A', cf1: 'B', sel: 'C' } }, { device: 'd', action: 'set', voltage: 601 }],
    [{ id: 'd', type: 'hlw8012', pins: { cf: 'A', cf1: 'B', sel: 'C' } }, { device: 'd', action: 'set', activePower: -1 }],
    [{ id: 'd', type: 'bl0942', pins: { tx: 'T', rx: 'R' } }, { device: 'd', action: 'set', current: 61 }],
  ];
  for (const [dev, stim] of rejects) {
    const circuit = await loadCircuit({ devices: [dev] });
    assert.throws(() => normalizeStimulus(stim, circuit.devices), { code: 'SIM_CIRCUIT_INVALID' }, `${dev.type} ${JSON.stringify(stim)}`);
  }

  // PCF8591 Mode 1 (3 diff relative to AIN3, wraps mod 3) & Mode 2 (mixed: AIN0, AIN1, AIN2-AIN3, wraps mod 3)
  const pcf = await bench({
    type: 'pcf8591',
    vref: 2.56,
    ain0: 1.50,
    ain1: 0.80,
    ain2: 1.20,
    ain3: 1.00,
    pins: { sda: 'SDA', scl: 'SCL' },
  });
  assert.equal(i2cWrite(pcf.i2c, 0x48, [0x14]), true); // mode=1, auto-inc=1, ch=0
  const m1 = i2cRead(pcf.i2c, 0x48, 5);
  assert.deepEqual(m1.slice(1), [50, (-20) & 0xff, 20, 50], 'mode 1: AIN0-3=+50, AIN1-3=-20, AIN2-3=+20, wrap ch0');
  assert.equal(i2cWrite(pcf.i2c, 0x48, [0x24]), true); // mode=2, auto-inc=1, ch=0
  const m2 = i2cRead(pcf.i2c, 0x48, 5);
  assert.deepEqual(m2.slice(1), [150, 80, 20, 150], 'mode 2: AIN0=150, AIN1=80, AIN2-3=+20, wrap ch0');

  // MCP3008 alternate start-bit alignment (start bit at MSB of Byte 0: 0b1_1_001_000 = 0xC8 for SGL ch1)
  const adc = await bench({
    type: 'mcp3008',
    chip: 'mcp3008',
    vref: 3.3,
    ch1: 1.65, // 512 = 0b10_0000_0000
    pins: { mosi: 'MOSI', miso: 'MISO', sck: 'SCK', cs: 'CS' },
  });
  adc.pin('CS', 0);
  const a0 = adc.spi.transfer(0xc8, { mode: 0, duplex: true }); // bit1 = Null(0), bit0 = B9(1)
  const a1 = adc.spi.transfer(0x00, { mode: 0, duplex: true }); // B8..B1 = 0x00
  const a2 = adc.spi.transfer(0x00, { mode: 0, duplex: true }); // bit7 = B0(0)
  adc.pin('CS', 1);
  assert.equal(((a0 & 0x01) << 9) | (a1 << 1) | ((a2 >> 7) & 1), 512, 'alternate start-bit alignment shifts exact 10-bit code');

  // BL0942 remaining single-register reads (0x03..0x05, 0x07..0x09) + power cycle
  const bl = await uartWorld([{ id: 'm', type: 'bl0942', pins: { tx: 'TX', rx: 'RX' }, voltage: 230, current: 1.2, activePower: 276, energy: 4.5 }]);
  for (const reg of [0x03, 0x04, 0x05, 0x07, 0x08, 0x09]) {
    bl.send([0x58, reg]);
    bl.advance(40 * MS);
    const rep = bl.take();
    assert.equal(rep.length, 4, `register 0x0${reg} returns 4 bytes`);
    assert.deepEqual([rep[3]], computeChecksum('invSum8', rep.slice(0, 3), (0x58 + reg) & 0xff));
  }
  bl.act({ device: 'm', power: false });
  bl.act({ device: 'm', power: true });
  bl.send([0x58, 0x08]);
  bl.advance(40 * MS);
  assert.equal(decodeField(bl.take(), 0, { type: 'u16le' }), 20000);

  // HT16K33 key RAM (0x40..0x45), INT flag (0x60), ROW/INT setup (0xA3) and extra byte after non-RAM command
  const led = await bench({ type: 'ht16k33', pins: { sda: 'SDA', scl: 'SCL' } });
  assert.equal(i2cWrite(led.i2c, 0x70, [0xa3]), true);
  assert.equal(led.state().rowInt, 3);
  assert.deepEqual(i2cWriteRead(led.i2c, 0x70, [0x40], 6), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(i2cWriteRead(led.i2c, 0x70, [0x60], 1), [0]);
  assert.equal(i2cWrite(led.i2c, 0x70, [0x21, 0x99]), true); // extra data byte after non-RAM cmd
  assert.equal(led.state().unmodeled, 1);
});
