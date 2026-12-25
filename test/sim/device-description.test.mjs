/**
 * [INPUT]: 公开 simDevices、实际设备世界、UART_DESCRIPTORS、电路刺激与引擎时钟合同，显式提供开关执行器、默认八键播放器接线与三类内联描述符（i2c/spi/uart-sensor）配置。
 * [OUTPUT]: 设备描述的序列化（含按参数覆盖多组型号的 chipsBy；描述文件设备按 address 分时键是允许地址）、实时/计划刺激的一致性及动态描述的离线回归。
 * [POS]: test/sim；不依赖固件工具链。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as builder from '../../src/index.mjs';
import { DEVICE_TYPES, deviceSetParams } from '../../src/sim/devices/index.mjs';
import { UART_DESCRIPTORS } from '../../src/sim/devices/uart/described/index.mjs';
import { BleController } from '../../src/sim/esp/ble-controller.mjs';
import { SoftApPeer } from '../../src/sim/esp/softap-peer.mjs';
import { loadCircuit, normalizeStimulus } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { watchPins } from '../../src/sim/world/pins.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const { runtimeInfo, simDescriptors, simDevices } = builder;
const describe = (type, options) => simDevices(options).find((d) => d.type === type);
const wire = (type, pins) => ({ id: 'sensor', type, pins });
const set = (args) => ({ device: 'sensor', action: 'set', ...args });
/* 必填参数（没有缺省、由宿主按实物给出）的设备，测试给一个合法值 */
const REQUIRED = {
  'ascii-probe': { model: 'sht30', baud: 9600 }, 'i80': { controller: 'ili9341' },
  'sh1107': { address: 0x3c }, 'serial-contact-bank': { channels: 4 },
  'power-timer-relay': { model: 'yl21' }, 'low-side-switch': { gatePull: 'down', freewheel: 'diode' }, 'trigger-player': { busyActive: 'high' }, 'winsen-gas': { model: 'ze08-ch2o' }, 'audio-amp': { chip: 'pam8403' }, ad9833: { mclkHz: 25e6 }, mcp2515: { oscillatorHz: 8e6 }, 'wifi-client': { ssid: 'phone-ap' } };

test('the public pin directory describes every real pin state and identifies precise timing evidence', () => {
  assert.equal(typeof builder.simPinObservations, 'function');
  const metadata = JSON.parse(JSON.stringify(builder.simPinObservations()));
  const expectedUnits = {
    level: null, driven: null, dutyPct: '%', frequencyHz: 'Hz', transitions: null,
    totalHighMs: 'ms', totalLowMs: 'ms', lastHighMs: 'ms', lastLowMs: 'ms', timing: null, peripheralClock: null,
  };
  assert.deepEqual(Object.fromEntries(metadata.map(({ path, unit }) => [path, unit])), expectedUnits);
  for (const timing of ['controlled', 'wall']) {
    let us = 0;
    const port = new McuPort({ engine: 'fixture', caps: ['gpio-out'], resolve: (name) => name, hw: { nowUs: () => us, input() {} } });
    port.powered = true;
    const pins = watchPins({ port, timing, observe: [], targets: ['A'] });
    for (const level of [0, 1, 0, 1, 0, 1, 0]) {
      port.driver('A', level, null);
      us += 2000;
    }
    const state = pins.unit('A').inst.state();
    assert.deepEqual(metadata.map(({ path }) => path).sort(), Object.keys(state).sort());
    assert.equal(state.timing, timing);
    for (const { path, type, unit, nullable, requiresControlledClock } of metadata) {
      if (!(nullable === true && state[path] === null)) assert.equal(typeof state[path], type, path);
      assert.equal(requiresControlledClock === true, unit === 'ms', path);
    }
  }
});

test('the JSON directory distinguishes writable physical inputs, initial settings and engine clock limits', async () => {
  assert.ok((await runtimeInfo()).features.includes('simulation.device-description.v1'));
  const hr = JSON.parse(JSON.stringify(describe('max30102')));
  assert.equal(hr.schema, 'iterb.device-description/1');
  assert.equal(hr.levelCeiling, 'device');
  assert.deepEqual(hr.buses, ['i2c']);
  assert.deepEqual(hr.needs, ['i2c']);
  assert.equal(hr.timing.qemu, 'wall');
  assert.equal(hr.timing['esp-emu'], 'controlled');
  assert.equal(describe('spi-monitor').levelCeiling, 'interface');
  assert.deepEqual(hr.setParams.map((p) => p.name).sort(), ['bpm', 'finger', 'perfusion', 'spo2', 'temperature']);
  const bpm = hr.setParams.find((p) => p.name === 'bpm');
  assert.deepEqual([bpm.type, bpm.unit, bpm.min, bpm.max, bpm.default], ['number', 'bpm', 0, 250, 72]);
  assert.equal(bpm.settleMs, 640); // 32 conversions at 50 samples per second
  assert.deepEqual(bpm.signalPeriodMs, { numerator: 60_000, divisor: 'bpm' });
  assert.deepEqual(hr.observations.find((p) => p.path === 'bpm'), { path: 'bpm', type: 'number', unit: 'bpm' });
  assert.equal(describe('ds3231').params.battery.default, true);
  assert.ok(!describe('ds3231').setParams.some((p) => p.name === 'battery' || p.name === 'osf'));
  assert.ok(!describe('dht').setParams.some((p) => p.name === 'model'));
});

test('a device that covers several part numbers through a parameter maps every value of that parameter to its chips (chipsBy)', () => {
  const selectors = new Set(['chip', 'model', 'part']);
  for (const d of JSON.parse(JSON.stringify(simDevices()))) {
    const { params = {} } = DEVICE_TYPES.get(d.type);
    if (d.chipsBy?.param === 'address') {
      /* 描述文件设备：订货型号定 I2C 地址，键是 '0x44' 写法的地址，每个都是参数接受的地址 */
      const spec = params.address;
      for (const key of Object.keys(d.chipsBy.values)) {
        assert.match(key, /^0x[0-9a-f]{2}$/, `${d.type}: chipsBy address key ${key}`);
        assert.ok(spec.check(spec.parse(key)), `${d.type}: ${key} is an allowed address`);
      }
      assert.deepEqual(d.chips, [...new Set(Object.values(d.chipsBy.values).flat())], `${d.type}: chips is the union of chipsBy`);
      continue;
    }
    if (d.chipsBy) {
      const spec = params[d.chipsBy.param];
      assert.equal(spec?.type, 'enum', `${d.type}: chipsBy.param is an enum parameter`);
      assert.deepEqual(Object.keys(d.chipsBy.values), spec.values, `${d.type}: every ${d.chipsBy.param} value declares its chips`);
      assert.deepEqual(d.chips, [...new Set(Object.values(d.chipsBy.values).flat())], `${d.type}: chips is the union of chipsBy`);
      continue;
    }
    const selector = Object.keys(params).find((name) => selectors.has(name) && params[name].type === 'enum');
    assert.ok(!selector || d.chips.length <= 1, `${d.type}: ${d.chips.length} chips selected by ${selector} need chipsBy`);
  }
});

test('scheduled and live stimuli enforce the advertised input type, range and argument dependencies', async () => {
  const hr = wire('max30102', { sda: 'A4', scl: 'A5' });
  const rtc = wire('ds3231', { sda: 'A4', scl: 'A5' });
  const goodHr = set({ bpm: 110, finger: false });
  const h = await loadCircuit({ devices: [hr], stimuli: [goodHr] });
  assert.deepEqual(h.stimuli[0].args, goodHr);
  for (const [device, args] of [
    [hr, { bpm: 251 }], [hr, { bpm: '110' }], [hr, { finger: 'false' }], [hr, { redGain: 200 }],
    [rtc, { time: '2027-02-29T23:59:50' }], [rtc, { time: '2026-12-31T23:59:50Z' }], [rtc, { hour12: false }],
  ]) {
    const circuit = await loadCircuit({ devices: [device] });
    assert.throws(() => normalizeStimulus(set(args), circuit.devices), { code: 'SIM_CIRCUIT_INVALID' });
    await assert.rejects(loadCircuit({ devices: [device], stimuli: [set(args)] }), { code: 'SIM_CIRCUIT_INVALID' });
  }
  const goodRtc = set({ time: '2026-12-31T23:59:50', hour12: false });
  const r = await loadCircuit({ devices: [rtc], stimuli: [goodRtc] });
  assert.deepEqual(r.stimuli[0].args, goodRtc);
  const date = describe('ds3231').setParams.find((p) => p.name === 'time');
  assert.deepEqual([date.type, date.format, date.minYear, date.maxYear], ['datetime', 'local', 2000, 2199]);
});

test('inline descriptor exports the same quantity range that its set action accepts', async () => {
  const descriptor = simDescriptors().bh1750;
  assert.deepEqual(describe('i2c-sensor').setParams, []);
  const device = { ...wire('i2c-sensor', { sda: 'A4', scl: 'A5' }), descriptor };
  const model = describe('i2c-sensor', { descriptor });
  const lux = model.setParams.find((p) => p.name === 'lux');
  assert.equal(lux.unit, 'lx');
  await loadCircuit({ devices: [device], stimuli: [set({ lux: lux.max })] });
  await assert.rejects(loadCircuit({ devices: [device], stimuli: [set({ lux: lux.max + 1 })] }), { code: 'SIM_CIRCUIT_INVALID' });
  const reserved = { ...descriptor, quantities: { ...descriptor.quantities, at: { min: 0, max: 1, default: 0 } } };
  assert.throws(() => simDevices({ descriptor: reserved }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ ...device, descriptor: reserved }] }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('console, power and device actions cannot be mixed in scheduled or live stimuli', async () => {
  const sensor = wire('max30102', { sda: 'A4', scl: 'A5' });
  const circuit = await loadCircuit({ devices: [sensor] });
  for (const raw of [
    set({ bpm: 'broken', power: false }), set({ bpm: 'broken', console: 'x' }),
    { power: false, console: 'x' }, { device: 'sensor', console: 'x' }, { power: false, bpm: 'broken' },
  ]) {
    assert.throws(() => normalizeStimulus(raw, circuit.devices), { code: 'SIM_CIRCUIT_INVALID' });
    await assert.rejects(loadCircuit({ devices: [sensor], stimuli: [raw] }), { code: 'SIM_CIRCUIT_INVALID' });
  }
  const valid = await loadCircuit({ devices: [sensor], stimuli: [{ power: false }, { device: 'sensor', power: true }, { console: 'x' }] });
  assert.deepEqual(valid.stimuli.map((s) => s.op), ['power', 'device-power', 'console']);
});

test('the DHT11 descriptor and accepted inputs match its unsigned frame and differ from DHT22', async () => {
  const dht11 = { ...wire('dht', { data: 'A' }), model: 'dht11' };
  const circuit = await loadCircuit({ devices: [dht11], stimuli: [set({ temperature: 50, humidity: 90 })] });
  for (const outOfRange of [{ temperature: -10 }, { temperature: 51 }, { humidity: 19 }, { humidity: 91 }]) {
    await assert.rejects(loadCircuit({ devices: [{ ...dht11, ...outOfRange }] }), { code: 'SIM_CIRCUIT_INVALID' });
    assert.throws(() => normalizeStimulus(set(outOfRange), circuit.devices), { code: 'SIM_CIRCUIT_INVALID' });
    await assert.rejects(loadCircuit({ devices: [dht11], stimuli: [set(outOfRange)] }), { code: 'SIM_CIRCUIT_INVALID' });
  }
  const port = new McuPort({ engine: 'fixture', caps: ['gpio-in', 'timed-read'], resolve: (n) => n, hw: { nowUs: () => 0, input() {} } });
  port.powered = true;
  createWorld({ circuit, port });
  port.fireDue();
  assert.deepEqual(port.askRead('dht', 'A'), [90, 0, 50, 0, 140]);
  const specs = Object.fromEntries(describe('dht').setParams.map((spec) => [spec.name, spec.rangeBy]));
  assert.deepEqual(specs, {
    temperature: { param: 'model', values: { dht11: { min: 0, max: 50 }, dht22: { min: -40, max: 80 } } },
    humidity: { param: 'model', values: { dht11: { min: 20, max: 90 }, dht22: { min: 0, max: 100 } } },
  });
  await loadCircuit({ devices: [{ ...dht11, model: 'dht22', temperature: -10, humidity: 10 }], stimuli: [set({ temperature: -10, humidity: 10 })] });
});

test('I2C register set retains hexadecimal literals and validates the whole string and configured width', async () => {
  const device = { ...wire('i2c-regs', { sda: 'A4', scl: 'A5' }), address: 0x68 };
  const circuit = await loadCircuit({ devices: [device], stimuli: [set({ register: '0x75', value: '  0X68  ' })] });
  const port = new McuPort({ engine: 'fixture', caps: ['i2c'], resolve: (n) => n, hw: { nowUs: () => 0, i2cIndex: () => 0 }, buses: { i2c: 1 } });
  port.powered = true;
  const w = createWorld({ circuit, port });
  port.fireDue();
  w.send(set({ register: '76', value: '6a' })); w.pump();
  const bus = port.i2c[0];
  bus.start(); assert.equal(bus.connect(0x68, true), true); bus.write(0x75);
  bus.start(); assert.equal(bus.connect(0x68, false), true);
  assert.deepEqual([bus.read(), bus.read()], [0x68, 0x6a]);
  for (const args of [{ register: '0x100', value: 0 }, { register: 0, value: '0x68junk' }, { register: 0, value: '' }]) {
    assert.throws(() => w.send(set(args)), { code: 'SIM_CIRCUIT_INVALID' });
  }
  assert.deepEqual(describe('i2c-regs').setParams.map(({ encoding }) => encoding), ['hex', 'hex']);
});

test('inline state rejects unreachable dotted keys while nested state can be probed', async () => {
  const base = simDescriptors().bh1750;
  const descriptor = { ...base, state: { 'sample.lux': 'q.lux' } };
  const device = wire('i2c-sensor', { sda: 'A4', scl: 'A5' });
  assert.throws(() => simDevices({ descriptor }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ ...device, descriptor }] }), { code: 'SIM_CIRCUIT_INVALID' });
  const nested = { ...base, state: { sample: { lit: { lux: 17 } } } };
  const port = new McuPort({ engine: 'fixture', caps: ['i2c'], resolve: (n) => n, hw: { nowUs: () => 0, i2cIndex: () => 0 }, buses: { i2c: 1 } });
  port.powered = true;
  const w = createWorld({ port, circuit: await loadCircuit({ devices: [{ ...device, descriptor: nested }], probes: [{ device: 'sensor', path: 'sample.lux' }] }) });
  assert.equal(w.probes()[0].values[0].value, 17);
});

/* 只有出厂值写在手册里才有缺省的 UART 模组参数：自动波特率模组的主机波特率、项目配置的帧表、透传模组的链路形态 */
const UART_CONFIGS = {
  'at-modem': { baud: 9600 },
  'uart-bridge': { baud: 9600, link: 'broadcast' },
  'uart-event': { baud: 9600, frames: '1=01' },
  'serial-hmi': { pages: [{ name: 'p0', components: [{ name: 't0', attrs: { txt: '' } }] }] },
};

const INLINE_DESCRIPTOR_DEVICES = new Set(['i2c-sensor', 'spi-sensor', 'uart-sensor']);

test('each registered static set action exports typed arguments accepted by the real circuit parser', async () => {
  const devices = JSON.parse(JSON.stringify(simDevices()));
  for (const d of devices) {
    assert.ok(d.observations.length || INLINE_DESCRIPTOR_DEVICES.has(d.type), `${d.type}: observable state is missing`);
    if (INLINE_DESCRIPTOR_DEVICES.has(d.type)) continue; // Tested with an actual inline descriptor above / below.
    assert.equal(d.setParams.length > 0, d.actions.includes('set'), d.type);
    if (!d.setParams.length) continue;
    const args = {};
    for (const p of d.setParams) {
      assert.ok(p.description && 'unit' in p, `${d.type}.${p.name}: input metadata is missing`);
      args[p.name] = p.default ?? p.min ?? (p.type === 'boolean' ? false : p.values?.[0]);
    }
    if (d.type === 'ds1307') args.time = '2026-11-12T23:59:50';
    if (d.type === 'serial-contact-bank') args.frame = 'A00101A2';
    if (d.type === 'power-timer-relay') args.delayMs = 500;
    const device = { ...wire(d.type, Object.fromEntries(d.pins.map((pin) => [pin, pin]))), ...REQUIRED[d.type] };
    if (d.type === 'i2c-regs') device.address = 0x30;
    Object.assign(device, UART_CONFIGS[d.type]);
    // 对每个实际机型验证允许的输入，并核对合并后覆盖目录里的全部控件。
    const variants = d.type === 'ascii-probe' ? ['sht30', 'tcs230', 'max31865'] : [device.model];
    const seen = new Set();
    for (const model of variants) {
      const selected = model === undefined ? device : { ...device, model };
      const controls = deviceSetParams(DEVICE_TYPES.get(d.type), selected);
      const values = Object.fromEntries(Object.entries(args).filter(([key]) => key in controls));
      for (const name of Object.keys(values)) seen.add(name);
      const circuit = await loadCircuit({ devices: [selected], stimuli: [set(values)] });
      assert.deepEqual(circuit.stimuli[0].args, set(values), d.type);
    }
    assert.deepEqual(seen, new Set(Object.keys(args)), d.type);
  }
});

test('configuration bounds and required companions are enforced for composed set actions', async () => {
  const regs = { ...wire('i2c-regs', { sda: 'A4', scl: 'A5' }), address: 0x30 };
  const oneWire = { ...wire('ds18b20', { dq: 'D2' }), count: 2 };
  await loadCircuit({ devices: [{ ...regs, width: 2 }], stimuli: [set({ register: 256, value: 0 })] });
  await loadCircuit({ devices: [oneWire], stimuli: [set({ sensor: 1, temperature: 32 })] });
  await assert.rejects(loadCircuit({ devices: [regs], stimuli: [set({ register: 256, value: 0 })] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [regs], stimuli: [set({ value: 0 })] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [oneWire], stimuli: [set({ sensor: 2, temperature: 32 })] }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('observable metadata describes real device states in the wired world', async () => {
  const descriptor = simDescriptors().bh1750;
  const spiDescriptor = simDescriptors().icm20948;
  const uartDescriptor = UART_DESCRIPTORS['ndir-gas'];
  const configs = {
    'switch-actuator': { kind: 'relay', activeLevel: 'low' },
    'stepper-driver': { chip: 'a4988' },
    ...REQUIRED,
    'i2c-regs': { address: 0x30 },
    'i2c-sensor': { descriptor },
    'spi-sensor': { descriptor: spiDescriptor },
    'uart-sensor': { descriptor: uartDescriptor },
    keypad: { keys: [['K']] },
    ws2812: { count: 1 },
    'timing-relay': { delayMs: 100 },
    ...UART_CONFIGS,
  };
  for (const rawD of simDevices({ descriptor })) {
    const d = rawD.type === 'spi-sensor'
      ? simDevices({ descriptor: spiDescriptor }).find((x) => x.type === rawD.type)
      : rawD.type === 'uart-sensor'
        ? simDevices({ uartDescriptor }).find((x) => x.type === rawD.type)
        : rawD;
    const required = d.variants?.pins[configs[d.type]?.[d.variants.by] ?? d.params[d.variants.by].default]?.channels;
    const pins = [...d.pins, ...(required ? Object.values(required).flat() : []), ...(d.type === 'keypad' ? ['r1'] : []),
      /* 默认八键板必接 io0。仅九路固定曲目允许任接一路。 */
      ...(d.type === 'trigger-player' ? ['io0'] : []),
      /* dc-motor 两端都是可选针（一端可以 tied 在电源轨上），但至少要接一端；这里两端都接 */
      ...(d.type === 'dc-motor' ? ['m1', 'm2'] : []),
      /* bus-servo 接 tx 与 rx，或只接单线 signal */
      ...(d.type === 'bus-servo' ? ['tx', 'rx'] : [])];
    const device = { ...wire(d.type, Object.fromEntries(pins.map((pin) => [pin, pin]))), ...configs[d.type] };
    const port = new McuPort({
      engine: 'fixture', caps: d.needs, resolve: (name) => name,
      hw: { nowUs: () => 0, input: () => {}, adcPin: () => true, analog: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 },
      buses: { i2c: 1, spi: 1, uart: 1 },
    });
    port.powered = true;
    port.ble = new BleController();
    port.wifiLink = () => () => {};
    port.softAp = new SoftApPeer({ nowUs: () => 0 });
    const circuit = await loadCircuit({ devices: [device] });
    const state = createWorld({ circuit, port }).report().sensor.state;
    const top = d.observations.map((o) => o.path);
    for (const key of Object.keys(state)) assert.ok(top.includes(key), `${d.type}: state "${key}" is undocumented`);
    for (const { path, type } of d.observations) {
      const value = path.split('.').reduce((s, key) => s?.[key], state);
      if (value === undefined || value === null || type === 'mixed') continue;
      assert.equal(Array.isArray(value) ? 'array' : typeof value, type, `${d.type}.${path}`);
    }
  }
});
