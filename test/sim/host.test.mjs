/**
 * [INPUT]: 依赖 src/sim 的电路合同、设备世界、引脚观测、断言与探针、设备模型（led、button、uart-peer、显示、ble-central）、ESP 端口与 simulate 的纯函数；不需要固件、工具链与网络。
 * [OUTPUT]: 宿主集成补齐的离线回归：MCU 引脚观测（pin 事件合并发布、PWM 与慢信号的去重、'all'、未知引脚启动前失败）与引脚断言（时间窗按边沿补采）、
 *           只读探针（三种时机、不带算子、整块电路接不上时查不了）、显示帧事件带面板开关（on / inverted / sleep）、SSD1680 的 RAM 反相选项、
 *           LED 浮空不亮、按键模块的板载上下拉、uart-peer 双向字节与动作参数校验、BLE 按句柄读写订阅与属性表、构建属性与仿真变体的合并；扬声器 active 逐采样点求值（时间窗抓到 80 ms 提示音）与一段段声音的时长；EdgeMeter 停下后孤立边沿不复活；BLE UUID 规范化（128 位 SIG UUID 与短形式等价）与目标找不到的结构化失败。
 * [POS]: test/sim 的宿主集成证据，npm test 必跑；固件级证据在 host.firmware.test.mjs（ITERB_E2E=1）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { circuitResult, mergeProperties, planCircuit, verdict } from '../../src/sim/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', 'adc', 'i2c', 'spi', 'i2s', 'uart', 'wifi', 'ble'];

/* 手动时钟的假引擎：测试自己推进时间、自己当 MCU；名字以 Z 开头的引脚在这块“板子”上不存在 */
function bench() {
  let t = 0; const inputs = new Map();
  const hw = { nowUs: () => t, input: (pin, level) => inputs.set(pin, level), adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => (n.startsWith('Z') ? null : n), hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  return { port, inputs, now: () => t, advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; } };
}

async function world(circuit) {
  const b = bench(); const events = [];
  const w = createWorld({ circuit: await loadCircuit(circuit), port: b.port, onEvent: (e) => events.push(e) });
  return { ...b, w, events, state: (id) => w.report()[id].state };
}

const invalid = (circuit) => assert.rejects(loadCircuit(circuit), (e) => e.code === 'SIM_CIRCUIT_INVALID');
/* 在绝对时刻 ms 把引脚驱动成 level（MCU 推挽输出） */
const driveAt = (b, pin, plan) => { for (const [ms, level] of plan) b.port.at(ms * 1000, () => b.port.driver(pin, level, null)); };

/* ---------------- 1. MCU 引脚观测 ---------------- */
test('observed MCU pins publish coalesced pin events with level, drive and PWM figures, only on change', async () => {
  const b = await world({ devices: [], observe: ['D13'] });
  driveAt(b, 'D13', [[0, 1], [500, 0], [1000, 1], [1500, 0], [2000, 1]]);
  b.advance(2_200_000);
  b.w.finish();
  const pins = b.events.filter((e) => e.kind === 'pin');
  assert.ok(pins.every((e) => e.device === null));
  assert.deepEqual(pins.map((e) => [e.us, e.data.pin, e.data.level, e.data.driven]), [[33_000, 'D13', 1, true], [533_000, 'D13', 0, true], [1_033_000, 'D13', 1, true], [1_533_000, 'D13', 0, true], [2_033_000, 'D13', 1, true]]);
  assert.deepEqual(Object.keys(pins[0].data), ['pin', 'level', 'driven', 'dutyPct', 'frequencyHz']);
  assert.equal(pins[2].data.frequencyHz, 0, 'one rise-to-rise interval is not yet a period');
  assert.deepEqual([pins[4].data.frequencyHz, pins[4].data.dutyPct], [1, 50], 'Blink at 1 Hz, once it repeats, is still a slow signal: published per level');
});

test('a PWM faster than the publish interval is published by duty and frequency, not by every level', async () => {
  const b = await world({ devices: [], observe: ['D9'] });
  for (let ms = 0; ms < 200; ms++) driveAt(b, 'D9', [[ms, 1], [ms + 0.25, 0]]);
  b.advance(260_000);
  const pins = b.events.filter((e) => e.kind === 'pin');
  assert.ok(pins.length <= 3, `a 1 kHz train makes a handful of events, not hundreds (${pins.length})`);
  const steady = pins.find((e) => e.data.frequencyHz === 1000);
  assert.deepEqual([steady.data.dutyPct, steady.data.frequencyHz], [25, 1000]);
  assert.deepEqual(pins.at(-1).data, { pin: 'D9', level: 0, driven: true, dutyPct: null, frequencyHz: 0 }, 'the train stopped: steady low');
});

test("observe 'all' reports every pin whose level changes, including ones the circuit never named", async () => {
  const b = await world({ devices: [], observe: 'all' });
  driveAt(b, 'D2', [[1, 1]]); driveAt(b, 'D7', [[2, 0]]);
  b.port.at(3000, () => b.port.driver('D8', null, 1));
  b.advance(100_000);
  const seen = b.events.filter((e) => e.kind === 'pin').map((e) => [e.data.pin, e.data.level, e.data.driven]);
  assert.deepEqual(seen, [['D2', 1, true], ['D7', 0, true], ['D8', 1, false]], 'a pull-up input is high but not driven');
});

test('pins in expect and probes are watched without publishing; unknown pins fail before the firmware starts', async () => {
  const b = await world({ devices: [], expect: [{ pin: 'D13', path: 'level', equals: 1 }] });
  driveAt(b, 'D13', [[0, 1]]);
  b.advance(100_000);
  assert.equal(b.events.length, 0, 'not in observe: no pin events');
  assert.deepEqual(b.w.checks(), [{ pin: 'D13', path: 'level', equals: 1, ok: true, actual: 1, level: 'device' }]);
  await assert.rejects(world({ devices: [], expect: [{ pin: 'Z9', path: 'level', equals: 1 }] }), (e) => e.code === 'SIM_PIN_UNKNOWN');
  await assert.rejects(world({ devices: [], observe: ['Z1'] }), (e) => e.code === 'SIM_PIN_UNKNOWN');
});

test('pin checks over a time window: Blink on the board LED, and a pulse between two samples is caught at its edge', async () => {
  const b = await world({ devices: [], expect: [
    { pin: 'D13', path: 'level', from: '100ms', to: '400ms', mode: 'always', equals: 1 },
    { pin: 'D13', path: 'level', from: '600ms', to: '900ms', mode: 'always', equals: 0 },
    { pin: 'D13', path: 'level', from: 0, to: '2s', mode: 'ever', every: '100ms', equals: 0 },
    { pin: 'D5', path: 'level', from: 0, to: '50ms', every: '20ms', mode: 'never', equals: 1 },
    { pin: 'D13', path: 'frequencyHz', at: '2100ms', near: [1, 0.01] },
  ] });
  driveAt(b, 'D13', [[0, 1], [500, 0], [1000, 1], [1500, 0], [2000, 1]]);
  driveAt(b, 'D5', [[25, 1], [25.1, 0]]);
  b.advance(2_200_000);
  const [high, low, ever, glitch, freq] = b.w.checks();
  assert.deepEqual([high.ok, low.ok, high.pin, high.level], [true, true, 'D13', 'device']);
  assert.deepEqual([ever.ok, ever.firstAt], [true, 500_000], 'the edge itself is a sample');
  assert.deepEqual([glitch.ok, glitch.firstAt], [false, 25_000], 'a 100 us pulse between 20 ms samples is not missed');
  assert.equal(freq.ok, true);
});

test('a failed pin check fails the run and names the pin', () => {
  assert.throws(() => verdict({ serial: '', checks: [{ pin: 'D13', path: 'level', ok: false, actual: 0 }] }), (e) => e.code === 'SIM_EXPECTATION_FAILED' && /pin D13\.level = 0/.test(e.message));
});

test('circuit validation: exactly one of device / pin, observe shape', async () => {
  await invalid({ devices: [{ id: 'l', type: 'led', pins: { pin: 'P' } }], expect: [{ device: 'l', pin: 'P', path: 'on', equals: true }] });
  await invalid({ devices: [], expect: [{ path: 'level', equals: 1 }] });
  await invalid({ devices: [], expect: [{ pin: { n: 1 }, path: 'level', equals: 1 }] });
  await invalid({ devices: [], observe: 'some' });
  await invalid({ devices: [], observe: [['D1']] });
  const c = await loadCircuit({ devices: [], observe: ['D1', 13] });
  assert.deepEqual(c.observe, ['D1', '13']);
  assert.deepEqual((await loadCircuit({ devices: [] })).observe, []);
});

/* ---------------- 2. 只读探针 ---------------- */
test('probes record values at an instant, on a grid and at the end, and never judge', async () => {
  const b = await world({ devices: [{ id: 'l', type: 'led', pins: { pin: 'P' } }], probes: [
    { device: 'l', path: 'on', at: '15ms' },
    { pin: 'P', path: 'level', from: 0, to: '30ms', every: '10ms' },
    { device: 'l', path: 'transitions' },
    { pin: 'P', path: 'level', from: 0, to: '1s' },
  ] });
  driveAt(b, 'P', [[12, 1], [25, 0]]);
  b.advance(40_000);
  const [at, grid, end, unfinished] = b.w.probes();
  assert.deepEqual(at, { device: 'l', path: 'on', at: '15ms', values: [{ us: 15_000, value: true }], complete: true });
  assert.deepEqual(grid.values, [{ us: 0, value: null }, { us: 10_000, value: null }, { us: 20_000, value: 1 }, { us: 30_000, value: 0 }]);
  assert.deepEqual([grid.from, grid.to, grid.every, grid.complete], [0, '30ms', '10ms', true]);
  assert.deepEqual(end.values, [{ us: 40_000, value: 2 }]);
  assert.deepEqual([unfinished.complete, unfinished.values.length], [false, 41], 'default 1 ms grid; the run ended before the window did');
  assert.equal(b.w.checks().length, 0);
});

test('probe values are snapshots, later state changes do not rewrite them', async () => {
  const b = await world({ devices: [{ id: 'btn', type: 'button', pins: { pin: 'B' } }], probes: [{ device: 'btn', path: '', at: 1 }] });
  b.advance(2000);
  b.w.send({ device: 'btn', action: 'press' }); b.w.pump();
  assert.equal(b.w.probes()[0].values[0].value, null, 'an empty path reads nothing, it is not the whole state');
  const c = await world({ devices: [{ id: 'p', type: 'uart-peer', pins: { tx: 'T', rx: 'R' } }], probes: [{ device: 'p', path: 'lines', at: 1 }] });
  for (const byte of Buffer.from('a\n')) c.port.uart[0].fromMcu(byte);
  c.advance(2000);
  for (const byte of Buffer.from('b\n')) c.port.uart[0].fromMcu(byte);
  assert.deepEqual(c.w.probes()[0].values[0].value, ['a']);
});

test('probes take no operators and no mode; with no world they are unverifiable like checks', async () => {
  await invalid({ devices: [], probes: [{ pin: 'P', path: 'level', equals: 1 }] });
  await invalid({ devices: [], probes: [{ pin: 'P', path: 'level', from: 0, to: 5, mode: 'ever' }] });
  await invalid({ devices: [], probes: [{ pin: 'P', path: 'level', from: 0 }] });
  await invalid({ devices: [], probes: [{ pin: 'P' }] });
  const circuit = await loadCircuit({ devices: [{ id: 'l', type: 'led', pins: { pin: 'D13' } }], expect: [{ pin: 'D13', path: 'level', equals: 1 }], probes: [{ pin: 'D13', path: 'level', at: 5 }] });
  const plan = planCircuit({ engine: 'renode', circuit, renode: {}, policy: 'report' });
  const r = circuitResult(null, plan);
  assert.deepEqual([r.checks[0].pin, r.checks[0].ok, r.checks[0].code], ['D13', null, 'ENGINE_NO_DEVICE_PORT']);
  assert.deepEqual(r.probes[0], { pin: 'D13', path: 'level', at: 5, values: [], complete: false, level: 'unverifiable', code: 'ENGINE_NO_DEVICE_PORT' });
});

/* ---------------- 3. 显示帧事件带面板开关 ---------------- */
const i2cWrite = (bus, address, bytes) => { bus.start(); bus.connect(address, true); for (const x of bytes) bus.write(x); bus.stop(); };
const frames = (b) => b.events.filter((e) => e.kind === 'frame').map((e) => e.data);

test('ssd1306 frame events carry on / inverted / allOn and a display switch alone makes a new frame', async () => {
  const b = await world({ devices: [{ id: 'o', type: 'ssd1306', pins: { sda: 'A', scl: 'B' } }] });
  const bus = b.port.i2c[0];
  i2cWrite(bus, 0x3c, [0x00, 0xaf]); b.advance(40_000);
  i2cWrite(bus, 0x3c, [0x00, 0xa7]); b.advance(40_000);
  i2cWrite(bus, 0x3c, [0x00, 0xae]); b.advance(40_000);
  const f = frames(b);
  assert.deepEqual(f.map((x) => [x.on, x.inverted, x.allOn]), [[true, false, false], [true, true, false], [false, true, false]]);
  assert.equal(new Set(f.map((x) => x.sha256)).size, 1, 'RAM never changed: the switches alone are new frames');
  assert.deepEqual([b.state('o').on, b.state('o').inverted], [false, true], 'same source as state');
});

test('st7789 frame events: on means display on and out of sleep; sleep and inverted ride along', async () => {
  const b = await world({ devices: [{ id: 't', type: 'st7789', pins: { mosi: 'M', sck: 'S', dc: 'DC' }, width: 4, height: 4 }] });
  const cmd = (c) => { b.port.driver('DC', 0, null); b.port.spi[0].transfer(c); };
  cmd(0x29); b.advance(40_000);
  cmd(0x11); b.advance(40_000);
  cmd(0x21); b.advance(40_000);
  cmd(0x10); b.advance(40_000);
  assert.deepEqual(frames(b).map((x) => [x.on, x.sleep, x.inverted]), [[false, true, false], [true, false, false], [true, false, true], [false, true, true]]);
});

test('max7219 segments events say per chip whether it is lit: shutdown is off, display test overrides it', async () => {
  const b = await world({ devices: [{ id: 'm', type: 'max7219', pins: { mosi: 'M', sck: 'S', cs: 'C' } }] });
  const reg = (r, v) => { b.port.driver('C', 0, null); b.port.spi[0].transfer(r); b.port.spi[0].transfer(v); b.port.driver('C', 1, null); };
  reg(0x0f, 1); b.advance(40_000);
  reg(0x0f, 0); b.advance(40_000);
  reg(0x0c, 1); b.advance(40_000);
  const ons = b.events.filter((e) => e.kind === 'segments').map((e) => e.data.modules[0].on);
  assert.deepEqual(ons, [true, false, true]);
  assert.equal(b.state('m').modules[0].on, true, 'same source as state');
});

test('ssd1680 Display Update Control 1 inverts or bypasses RAM into the panel at refresh', async () => {
  const b = await world({ devices: [{ id: 'e', type: 'ssd1680', pins: { mosi: 'M', sck: 'S', dc: 'DC', busy: 'BUSY' }, width: 8, height: 1, refreshMs: 0 }] });
  const cmd = (c, ...data) => { b.port.driver('DC', 0, null); b.port.spi[0].transfer(c); b.port.driver('DC', 1, null); for (const d of data) b.port.spi[0].transfer(d); };
  cmd(0x24, 0x0f); cmd(0x26, 0xf0);
  cmd(0x21, 0x48, 0x00); cmd(0x20); b.advance(1000);
  const s = b.state('e');
  assert.equal(Buffer.from(s.bw.data, 'base64')[0], 0xf0, 'A[3:0] = 8: BW RAM inverted');
  assert.equal(Buffer.from(s.red.data, 'base64')[0], 0x00, 'A[7:4] = 4: red RAM bypassed as 0');
});

/* ---------------- 4. LED 浮空不亮 ---------------- */
test('an LED is lit only when its pin sits at the conducting level; a floating pin lights neither polarity', async () => {
  const b = await world({ devices: [{ id: 'hi', type: 'led', pins: { pin: 'A' } }, { id: 'lo', type: 'led', pins: { pin: 'B' }, activeLow: true }] });
  assert.deepEqual([b.state('hi').on, b.state('lo').on], [false, false], 'nothing drives either pin yet');
  b.port.driver('A', 1, null); b.port.driver('B', 0, null);
  assert.deepEqual([b.state('hi').on, b.state('lo').on], [true, true]);
  b.port.driver('A', null, null); b.port.driver('B', null, null);
  assert.deepEqual([b.state('hi').on, b.state('lo').on], [false, false], 'released (INPUT) = floating = no current');
  b.port.driver('B', 1, null);
  assert.equal(b.state('lo').on, false);
});

test('an active-low LED blinking between low and floating counts only the low time as lit', async () => {
  const b = await world({ devices: [{ id: 'lo', type: 'led', pins: { pin: 'B' }, activeLow: true }] });
  /* 10 ms 周期：拉低 2 ms（亮），其余 8 ms 释放成浮空（不亮）；按“高电平占比取反”会算成 100% */
  for (let ms = 0; ms < 100; ms += 10) driveAt(b, 'B', [[ms, 0], [ms + 2, null]]);
  b.advance(95_000);
  const s = b.state('lo');
  assert.equal(s.frequencyHz, 100);
  assert.equal(s.dutyPct, 20);
});

/* ---------------- 5. 按键的板载上下拉 ---------------- */
test('a button module with an on-board pull-up reads high when released, low when pressed', async () => {
  const b = await world({ devices: [{ id: 'k', type: 'button', pins: { pin: 'K' }, pull: 'up' }, { id: 'd', type: 'button', pins: { pin: 'J' }, to: 'vcc', pull: 'down' }, { id: 'n', type: 'button', pins: { pin: 'N' } }] });
  assert.deepEqual([b.port.level('K'), b.inputs.get('K'), b.port.level('J'), b.inputs.get('J') ?? 0, b.port.level('N')], [1, 1, 0, 0, null]);
  b.w.send({ device: 'k', action: 'press' }); b.w.send({ device: 'd', action: 'press' }); b.w.pump();
  assert.deepEqual([b.port.level('K'), b.inputs.get('K'), b.port.level('J'), b.inputs.get('J')], [0, 0, 1, 1]);
  b.w.send({ device: 'k', action: 'release' }); b.w.send({ device: 'd', action: 'release' }); b.w.pump();
  assert.deepEqual([b.port.level('K'), b.port.level('J')], [1, 0]);
  b.port.driver('K', 0, null);
  assert.equal(b.port.level('K'), 0, 'the firmware driving the pin overrides the weak pull');
  await invalid({ devices: [{ id: 'k', type: 'button', pins: { pin: 'K' }, pull: 'sideways' }] });
});

/* ---------------- 6. uart-peer ---------------- */
test('uart-peer records bytes and lines from the MCU and sends text, hex, bytes or base64 at its baud', async () => {
  const b = await world({ devices: [{ id: 'gps', type: 'uart-peer', pins: { tx: 'TX', rx: 'RX' }, baud: 9600 }] });
  const link = b.port.uart[0]; const got = [];
  link.feed = (byte) => { got.push([byte, Math.round(b.now())]); return true; };
  for (const byte of Buffer.from('AT\r\nOK\r\npart')) link.fromMcu(byte);
  b.advance(40_000);
  const s = b.state('gps');
  assert.deepEqual([s.received, s.lines, s.partial, s.text], [12, ['AT', 'OK'], 'part', 'AT\r\nOK\r\npart']);
  const rx = b.events.filter((e) => e.kind === 'serial');
  assert.deepEqual(rx.map((e) => [e.data.direction, e.data.text, e.data.bytes]), [['rx', 'AT\r\nOK\r\npart', 12]], 'received bytes are published in one coalesced batch');
  b.w.send({ device: 'gps', action: 'send', text: '$GP' }); b.w.send({ device: 'gps', action: 'send', hex: '0d 0A' });
  b.w.send({ device: 'gps', action: 'send', bytes: [255] }); b.w.send({ device: 'gps', action: 'send', data: Buffer.from('!').toString('base64') });
  b.w.pump(); b.advance(20_000);
  assert.deepEqual(Buffer.from(got.map(([x]) => x)).toString('latin1'), '$GP\r\n\xff!');
  assert.ok(got[1][1] - got[0][1] >= 1000, 'one byte time at 9600 baud between bytes');
  assert.equal(b.state('gps').sent, 7);
  assert.deepEqual(b.events.filter((e) => e.data.direction === 'tx').map((e) => e.data.hex), ['244750', '0d0a', 'ff', '21']);
});

test('uart-peer send arguments are checked before the run, and a powered-off peer sends nothing', async () => {
  const peer = { id: 'p', type: 'uart-peer', pins: { tx: 'TX', rx: 'RX' } };
  await invalid({ devices: [peer], stimuli: [{ at: 0, device: 'p', action: 'send' }] });
  await invalid({ devices: [peer], stimuli: [{ at: 0, device: 'p', action: 'send', text: 'a', hex: '00' }] });
  await invalid({ devices: [peer], stimuli: [{ at: 0, device: 'p', action: 'send', hex: 'abc' }] });
  await invalid({ devices: [peer], stimuli: [{ at: 0, device: 'p', action: 'send', bytes: [256] }] });
  const b = await world({ devices: [peer] });
  assert.throws(() => b.w.send({ device: 'p', action: 'send', hex: 'zz' }), (e) => e.code === 'SIM_CIRCUIT_INVALID');
  const got = []; b.port.uart[0].feed = (x) => { got.push(x); return true; };
  b.w.send({ device: 'p', power: false }); b.w.send({ device: 'p', action: 'send', text: 'x' }); b.w.pump(); b.advance(10_000);
  assert.deepEqual([got.length, b.state('p').sent], [0, 0]);
});

/* ---------------- 8. BLE 按句柄 ---------------- */
function espBench() {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: () => {}, onConsole: () => {} });
  port.powered = true;
  return { port };
}

/* GATT 服务器夹具：服务 0x1234（句柄 1..5）里一个特征 0x5678（声明 2、值 3，可读可通知），描述符 CCCD 4 与用户描述 5 */
function gattServer(writes) {
  return (pdu) => {
    const at = pdu.length >= 3 ? pdu.readUInt16LE(1) : 0;
    if (pdu[0] === 0x02) return [0x03, 247, 0];
    if (pdu[0] === 0x10) return at === 1 ? [0x11, 6, 1, 0, 5, 0, 0x34, 0x12] : [0x01, 0x10, at & 0xff, at >> 8, 0x0a];
    if (pdu[0] === 0x08) return at === 1 ? [0x09, 7, 2, 0, 0x12, 3, 0, 0x78, 0x56] : [0x01, 0x08, at & 0xff, at >> 8, 0x0a];
    if (pdu[0] === 0x04) return at === 4 ? [0x05, 1, 4, 0, 0x02, 0x29, 5, 0, 0x01, 0x29] : [0x01, 0x04, at & 0xff, at >> 8, 0x0a];
    if (pdu[0] === 0x0a) return at === 3 ? [0x0b, ...Buffer.from('hi')] : at === 5 ? [0x0b, ...Buffer.from('desc')] : [0x01, 0x0a, at & 0xff, at >> 8, 0x02];
    if (pdu[0] === 0x12) { writes.push([at, [...pdu.subarray(3)]]); return [0x13]; }
    return [0x01, pdu[0], 0, 0, 0x06];
  };
}

async function phone(actions) {
  const e = espBench(); const events = []; const writes = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'p', type: 'ble-central' }] }), port: e.port, onEvent: (x) => events.push(x) });
  const c = e.port.ble; const server = gattServer(writes);
  c.fromHost(Buffer.concat([Buffer.from([1, 0x08, 0x20, 32, 6]), Buffer.from([5, 9]), Buffer.from('demo'), Buffer.alloc(25)])); c.nextEvent();
  c.fromHost(Buffer.from([1, 0x0a, 0x20, 1, 1])); c.nextEvent();
  w.send({ device: 'p', action: 'connect' });
  for (const a of actions) w.send({ device: 'p', ...a });
  w.pump();
  for (let i = 0; i < 80; i++) {
    await new Promise(setImmediate);
    const packet = c.nextEvent();
    if (packet[0] !== 2) continue;
    const reply = Buffer.from(server(packet.subarray(9)));
    const l2cap = Buffer.concat([Buffer.from([reply.length, 0, 4, 0]), reply]);
    c.fromHost(Buffer.concat([Buffer.from([2, 0x40, 0x20, l2cap.length, 0]), l2cap])); c.nextEvent();
  }
  return { state: w.report().p.state, events, writes };
}

test('ble-central publishes the discovered attribute table and reads, writes and subscribes by handle', async () => {
  const { state, events, writes } = await phone([
    { action: 'read', handle: 5 }, { action: 'read', handle: 3 }, { action: 'write', handle: 3, text: 'yo' }, { action: 'subscribe', handle: 4 }, { action: 'subscribe', uuid: '5678' }, { action: 'read', handle: 9 },
  ]);
  assert.deepEqual(state.attributes, [
    { handle: 1, end: 5, uuid: '1234', role: 'service' },
    { handle: 2, uuid: '5678', role: 'characteristic' },
    { handle: 3, uuid: '5678', role: 'value', properties: 0x12 },
    { handle: 4, uuid: '2902', role: 'descriptor', characteristic: '5678' },
    { handle: 5, uuid: '2901', role: 'descriptor', characteristic: '5678' },
  ]);
  assert.deepEqual(events.find((x) => x.kind === 'discovered').data.attributes, state.attributes, 'the table is in the discovered event, before any action');
  const ch = state.services[0].characteristics[0];
  assert.deepEqual([ch.handle, ch.declaration, Buffer.from(ch.value, 'base64').toString(), Buffer.from(ch.descriptors[1].value, 'base64').toString()], [3, 2, 'hi', 'desc']);
  assert.deepEqual(events.filter((x) => x.kind === 'read').map((x) => [x.data.handle, x.data.uuid]), [[5, '2901'], [3, '5678']]);
  assert.deepEqual(writes, [[3, [...Buffer.from('yo')]], [4, [1, 0]], [4, [1, 0]]], 'write by handle, then the CCCD by its own handle and via the uuid');
  assert.match(events.find((x) => x.kind === 'error').data.message, /no attribute at handle 9/);
});

/* 回应在 onAcl 里同步到达时，手机在同一仿真时刻就发出下一条请求：整段发现与动作不需要让出事件循环（不经微任务），
 * 所以完成时刻只由固件何时回应决定，与主机负载无关（同一固件两次运行的订阅时刻、通知数逐值相同） */
async function syncPhone(actions, { dropAfter = Infinity, respond } = {}) {
  const e = espBench(); const events = []; const writes = []; const sent = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'p', type: 'ble-central' }] }), port: e.port, onEvent: (x) => events.push(x) });
  const c = e.port.ble; const server = gattServer(writes);
  c.fromHost(Buffer.concat([Buffer.from([1, 0x08, 0x20, 32, 6]), Buffer.from([5, 9]), Buffer.from('demo'), Buffer.alloc(25)])); c.nextEvent();
  c.fromHost(Buffer.from([1, 0x0a, 0x20, 1, 1])); c.nextEvent();
  w.send({ device: 'p', action: 'connect' });
  for (const a of actions) w.send({ device: 'p', ...a });
  w.pump();
  /* 没有任何 await：固件一侧逐包回应，手机的续接必须在 fromHost 里同步发生 */
  for (let packet = c.nextEvent(); packet.length; packet = c.nextEvent()) {
    if (packet[0] !== 2) continue;
    sent.push(packet[9]);
    if (sent.length > dropAfter) break;
    const request = packet.subarray(9);
    const reply = Buffer.from(respond?.(request) ?? server(request));
    const l2cap = Buffer.concat([Buffer.from([reply.length, 0, 4, 0]), reply]);
    c.fromHost(Buffer.concat([Buffer.from([2, 0x40, 0x20, l2cap.length, 0]), l2cap]));
  }
  return { w, c, state: () => w.report().p.state, events, writes, sent };
}

test('ble-central: each ATT response triggers the next request synchronously, so discovery and actions finish without yielding to the event loop', async () => {
  const { state, events, writes, sent } = await syncPhone([{ action: 'read', handle: 3 }, { action: 'subscribe', uuid: '5678' }, { action: 'write', handle: 3, text: 'yo' }]);
  /* MTU、服务（两页）、特征（两页）、描述符、读、订阅（写 CCCD）、写 */
  assert.deepEqual(sent, [0x02, 0x10, 0x10, 0x08, 0x08, 0x04, 0x0a, 0x12, 0x12]);
  assert.deepEqual(events.filter((x) => x.device === 'p').map((x) => x.kind), ['advertising', 'connected', 'discovered', 'read', 'subscribed', 'written']);
  assert.deepEqual(writes, [[4, [1, 0]], [3, [...Buffer.from('yo')]]]);
  assert.deepEqual(state().failures, []);
});

test('ble-central: an action whose ATT response never comes because the link dropped is a BLE_LINK_LOST failure, and later actions run on the next connection', async () => {
  /* 第 7 个请求是 read：在它的回应之前固件断开 */
  const b = await syncPhone([{ action: 'read', handle: 3 }, { action: 'read', handle: 5 }], { dropAfter: 6 });
  assert.equal(b.sent.at(-1), 0x0a);
  b.c.fromHost(Buffer.from([1, 0x06, 0x04, 3, 0x40, 0x00, 0x13]));
  assert.deepEqual(b.state().failures.map(({ message, ...f }) => f), [{ action: 'read', code: 'BLE_LINK_LOST', handle: 3 }]);
  assert.deepEqual(b.events.filter((x) => x.device === 'p').map((x) => x.kind), ['advertising', 'connected', 'discovered', 'error', 'disconnected']);
  /* 重新连上：发现之后排队的 read handle 5 照常执行 */
  b.w.send({ device: 'p', action: 'connect' }); b.w.pump();
  const server = gattServer([]);
  for (let packet = b.c.nextEvent(); packet.length; packet = b.c.nextEvent()) {
    if (packet[0] !== 2) continue;
    const reply = Buffer.from(server(packet.subarray(9)));
    const l2cap = Buffer.concat([Buffer.from([reply.length, 0, 4, 0]), reply]);
    b.c.fromHost(Buffer.concat([Buffer.from([2, 0x40, 0x20, l2cap.length, 0]), l2cap]));
  }
  assert.deepEqual(b.events.filter((x) => x.kind === 'read').map((x) => [x.data.handle, Buffer.from(x.data.value, 'base64').toString()]), [[5, 'desc']]);
});

test('ble-central: a mismatched Prepare Write echo is canceled and reported without blocking the next action', async () => {
  const executes = [];
  const { state, events } = await syncPhone([{ action: 'write', handle: 3, text: 'a'.repeat(40) }, { action: 'read', handle: 3 }], {
    respond: (pdu) => {
      if (pdu[0] === 0x02) return [0x03, 23, 0];
      if (pdu[0] === 0x16) return [0x17, ...pdu.subarray(1, -1), 0];
      if (pdu[0] === 0x18) { executes.push(pdu[1]); return [0x19]; }
    },
  });
  assert.deepEqual(executes, [0]);
  assert.equal(state().failures[0].code, 'BLE_ATT_ERROR');
  assert.match(state().failures[0].message, /different handle, offset, or value/);
  assert.deepEqual(events.filter((e) => e.kind === 'written' || e.kind === 'read').map((e) => e.kind), ['read']);
});

test('ble-central actions need exactly one of uuid or handle, and a handle must be an ATT handle', async () => {
  const dev = { id: 'p', type: 'ble-central' };
  for (const bad of [{}, { uuid: '5678', handle: 3 }, { handle: 0 }, { handle: 70000 }, { handle: '3' }]) {
    await invalid({ devices: [dev], stimuli: [{ at: 0, device: 'p', action: 'read', ...bad }] });
  }
});

/* ---------------- 10. 构建属性透传 ---------------- */
test('caller build properties pass through and the sim variant appends to the same key instead of replacing it', () => {
  assert.deepEqual(mergeProperties(['build.extra_flags=-DX', 'compiler.c.elf.extra_flags=-Wl,-Map=m'], ['compiler.c.elf.extra_flags=-Wl,--wrap=a']),
    ['build.extra_flags=-DX', 'compiler.c.elf.extra_flags=-Wl,-Map=m -Wl,--wrap=a']);
  assert.deepEqual(mergeProperties([], ['k=v']), ['k=v']);
  assert.deepEqual(mergeProperties(['k=1'], []), ['k=1']);
});

/* 扬声器“在响”（HOST_CONTRACT §6 时间窗、§12）：active 随读取时刻求值，时间窗断言逐采样点能抓到 80 ms 的提示音；时长统计按一段段声音、精度一个信号周期 */
const square = (b, pin, fromMs, ms, hz) => {
  const period = 1000 / hz;
  for (let t = fromMs; t < fromMs + ms - 1e-9; t += period) driveAt(b, pin, [[t, 1], [t + period / 2, 0]]);
};
test('speaker: active is evaluated per sample, so a window catches an 80 ms beep; durations per sound match the tone length within one period', async () => {
  const b = await world({
    devices: [{ id: 'spk', type: 'speaker', pins: { pin: 'D5' } }],
    expect: [
      { device: 'spk', path: 'active', from: '50ms', to: '300ms', mode: 'ever', equals: true },
      { device: 'spk', path: 'active', from: '200ms', to: '390ms', mode: 'ever', equals: true },
      { device: 'spk', path: 'active', from: 0, to: '95ms', mode: 'always', equals: false },
      { device: 'spk', path: 'onCount', at: '350ms', equals: 1 },
      { device: 'spk', path: 'lastOnMs', at: '350ms', near: [80, 0.5] },
      { device: 'spk', path: 'onMs', at: '600ms', near: [200, 1] },
      { device: 'spk', path: 'lastOnMs', at: '1s', near: [500, 1] },
      { device: 'spk', path: 'longestOnMs', at: '1s', near: [500, 1] },
    ],
  });
  square(b, 'D5', 100, 80, 2000);   // 80 ms prompt at 2 kHz
  square(b, 'D5', 400, 500, 1000);  // 500 ms end tone at 1 kHz
  b.advance(1_000_000);
  assert.deepEqual(b.w.checks().map((c) => c.ok), [true, false, true, true, true, true, true, true], JSON.stringify(b.w.checks()));
  const s = b.state('spk');
  assert.deepEqual([s.active, s.onCount, s.onMs, s.lastOnAtMs], [false, 2, 0, 400]);
  assert.equal(s.lastOnMs, 499.5);
  assert.equal(s.totalOnMs, 79.75 + 499.5);
});

test('EdgeMeter: once a signal has stopped (3 periods without an edge), a lone edge later does not revive the old period', async () => {
  const b = await world({ devices: [{ id: 'spk', type: 'speaker', pins: { pin: 'D5' } }] });
  square(b, 'D5', 0, 10, 1000);
  driveAt(b, 'D5', [[10, 1], [50, 0]]);   // stops high, falls much later
  b.advance(50_100);
  assert.equal(b.state('spk').active, false);
  assert.equal(b.state('spk').onCount, 1);
});

/* UUID 等价（Bluetooth Core Spec Vol 3 Part B §2.5.1）：固件用 128 位写 SIG 的 180D / 2A37，GATT 上也是 128 位；宿主写 "2a37" 或完整 128 位都是同一个特征。
 * 服务器在每次 CCCD 写入之后发一个通知 */
const le128 = (uuid) => [...Buffer.from(uuid.replace(/-/g, ''), 'hex').reverse()];
const SIG = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;
async function heartRatePhone(actions) {
  const e = espBench(); const events = []; let beat = 0;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'p', type: 'ble-central' }] }), port: e.port, onEvent: (x) => events.push(x) });
  const c = e.port.ble;
  const server = (pdu) => {
    const at = pdu.length >= 3 ? pdu.readUInt16LE(1) : 0;
    if (pdu[0] === 0x02) return [[0x03, 247, 0]];
    if (pdu[0] === 0x10) return [at === 1 ? [0x11, 20, 1, 0, 4, 0, ...le128(SIG('180d'))] : [0x01, 0x10, at & 0xff, at >> 8, 0x0a]];
    if (pdu[0] === 0x08) return [at === 1 ? [0x09, 21, 2, 0, 0x10, 3, 0, ...le128(SIG('2a37'))] : [0x01, 0x08, at & 0xff, at >> 8, 0x0a]];
    if (pdu[0] === 0x04) return [at === 4 ? [0x05, 1, 4, 0, 0x02, 0x29] : [0x01, 0x04, at & 0xff, at >> 8, 0x0a]];
    if (pdu[0] === 0x12 && at === 4) return [[0x13], [0x1b, 3, 0, ++beat]];
    return [[0x01, pdu[0], 0, 0, 0x06]];
  };
  c.fromHost(Buffer.concat([Buffer.from([1, 0x08, 0x20, 32, 6]), Buffer.from([5, 9]), Buffer.from('hrm1'), Buffer.alloc(25)])); c.nextEvent();
  c.fromHost(Buffer.from([1, 0x0a, 0x20, 1, 1])); c.nextEvent();
  w.send({ device: 'p', action: 'connect' });
  for (const a of actions) w.send({ device: 'p', ...a });
  w.pump();
  for (let i = 0; i < 80; i++) {
    await new Promise(setImmediate);
    const packet = c.nextEvent();
    if (packet[0] !== 2) continue;
    for (const out of server(packet.subarray(9))) {
      const reply = Buffer.from(out);
      const l2cap = Buffer.concat([Buffer.from([reply.length, 0, 4, 0]), reply]);
      c.fromHost(Buffer.concat([Buffer.from([2, 0x40, 0x20, l2cap.length, 0]), l2cap])); c.nextEvent();
    }
  }
  return { state: w.report().p.state, events };
}

test('ble-central: a 128-bit SIG UUID and its 16-bit form name the same characteristic; keys are the canonical short form', async () => {
  for (const uuid of ['2a37', '2A37', '0x2A37', '00002A37-0000-1000-8000-00805F9B34FB', '00002a3700001000800000805f9b34fb']) {
    const { state, events } = await heartRatePhone([{ action: 'subscribe', uuid }]);
    assert.deepEqual(state.failures, [], uuid);
    assert.deepEqual(events.filter((x) => x.kind === 'subscribed').map((x) => x.data.uuid), ['2a37'], uuid);
    assert.deepEqual(state.notifications.map((n) => [n.uuid, n.handle, [...Buffer.from(n.value, 'base64')]]), [['2a37', 3, [1]]], uuid);
    assert.deepEqual([state.services[0].uuid, state.services[0].characteristics[0].uuid, state.services[0].characteristics[0].notifications], ['180d', '2a37', 1]);
    assert.deepEqual(state.attributes.map((a) => a.uuid), ['180d', '2a37', '2a37', '2902']);
  }
});

test('ble-central: an action whose target is not in the discovered table is a structured failure (event, log, failures), not silence', async () => {
  const { state, events } = await heartRatePhone([{ action: 'subscribe', uuid: '2a38' }, { action: 'read', handle: 9 }, { action: 'subscribe', handle: 1 }]);
  assert.deepEqual(state.failures.map(({ message, ...f }) => f), [
    { action: 'subscribe', code: 'BLE_TARGET_NOT_FOUND', uuid: '2a38' },
    { action: 'read', code: 'BLE_TARGET_NOT_FOUND', handle: 9 },
    { action: 'subscribe', code: 'BLE_TARGET_NOT_SUBSCRIBABLE', uuid: '180d', handle: 1 },
  ]);
  assert.match(state.failures[0].message, /no characteristic 2a38 .*characteristics: 2a37/);
  assert.deepEqual(events.filter((x) => x.kind === 'error').map((x) => x.data.code), ['BLE_TARGET_NOT_FOUND', 'BLE_TARGET_NOT_FOUND', 'BLE_TARGET_NOT_SUBSCRIBABLE']);
  assert.equal(state.log.filter((l) => l.kind === 'error').length, 3);
  assert.deepEqual(state.notifications, []);
  await invalid({ devices: [{ id: 'p', type: 'ble-central' }], stimuli: [{ at: 0, device: 'p', action: 'subscribe', uuid: 'heart-rate' }] });
});
