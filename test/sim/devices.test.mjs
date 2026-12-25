/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、设备模型、ESP 行协议与虚拟控制器；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归：引脚电气、定时器、电路校验、能力门禁、每类设备的协议语义（含 tm1637 两线协议，经假引擎与 ESP 行协议两条路径）、行协议分帧、BLE 控制器、虚拟局域网（含 NTP 应答字节、时间服务器域名、TLS 识别与复位、连接事实，没有模型的对端：MQTT CONNECT 识别、连 IP:1883 记 unanswered/refused 带端口、分段的 HTTP 方法与 TLS 记录头照常判定、UDP answered）、射频事实（V 帧、凭据与虚拟热点比对、凭据来源）、已配网设备（NVS 页格式按 IDF 文档读回校验、Wi-Fi 驱动的键与取值形状）。
 * [POS]: test/sim 的纯逻辑层证据，npm test 必跑；固件级证据在 firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BleController } from '../../src/sim/esp/ble-controller.mjs';
import { createHostlink } from '../../src/sim/esp/hostlink.mjs';
import { I2sHub } from '../../src/sim/esp/i2s-hub.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { spiFrame } from '../../src/sim/engines/rp2040.mjs';
import { PcmSink } from '../../src/sim/devices/audio/speaker.mjs';
import { EdgeMeter } from '../../src/sim/world/frame.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { clientProtocol, httpRequestStart, ipBytes, ipv4Frame, mqttConnect, ntpTimestamp, parseFrame, parseTcp, parseUdp, PROTO, tcpPayload, TCP_FLAG, tlsClientHello, udpPayload } from '../../src/sim/devices/net/packets.mjs';
import { radioResult } from '../../src/sim/index.mjs';
import { nvsCrc32 } from '../../src/sim/esp/nvs.mjs';
import { provisionedStation, seedNvs } from '../../src/sim/esp/provision.mjs';
import { parseVariantPins } from '../../src/arduino/variant-pins.mjs';
import { evaluateCheck } from '../../src/sim/world/checks.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', 'adc', 'i2c', 'spi', 'i2s', 'uart', 'wifi', 'ble'];

/* 手动时钟的假引擎：测试自己推进时间、自己当 MCU */
function bench(overrides = {}) {
  let t = 0; const inputs = new Map();
  const hw = { nowUs: () => t, input: (pin, level) => inputs.set(pin, level), adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0, ...overrides };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  return { port, inputs, advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; }, now: () => t, setNow: (v) => { t = v; } };
}

async function world(circuit, overrides) {
  const b = bench(overrides); const events = [];
  const w = createWorld({ circuit: await loadCircuit(circuit), port: b.port, onEvent: (e) => events.push(e) });
  return { ...b, w, events, state: (id) => w.report()[id].state };
}

const pulses = (b, pin, steps) => { for (const [level, us] of steps) { b.port.driver(pin, level, null); b.setNow(b.now() + us); } };

/* ---------------- 板卡引脚名 ---------------- */
test('variant pins come from the board header, including indirect names', () => {
  const pins = parseVariantPins('#define PIN_WIRE_SDA (4)\nstatic const uint8_t SDA = PIN_WIRE_SDA;\nstatic const uint8_t D1   = 5;\nstatic const uint8_t D6 = (0u);\n#define LED_BUILTIN 2\n#define OTHER 9\n');
  assert.deepEqual(Object.fromEntries(pins), { SDA: 4, D1: 5, D6: 0, LED_BUILTIN: 2 });
});

test('board names win over the bare number form on ESP ports', () => {
  const hw = { nowUs: () => 0, input: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port } = createEspPort({ engine: 'x', chip: 'esp32', aliases: new Map([['D1', 5]]), hw, write: () => {}, onConsole: () => {} });
  assert.equal(port.pinName('D1'), 'GPIO5');
  assert.equal(port.pinName('D2'), 'GPIO2');
  assert.equal(port.pinName('14'), 'GPIO14');
  assert.equal(port.has('wifi'), true, 'classic ESP32 now runs on esp-emu with 2.4 GHz Wi-Fi');
});

/* ---------------- 引脚电气 ---------------- */
test('pin level is out ?? ext ?? wire ?? pull, MCU reads ext ?? wire ?? pull ?? 0', () => {
  const { port, inputs } = bench();
  port.driver('A', null, 1);
  assert.equal(port.level('A'), 1); assert.equal(inputs.get('A'), 1);
  port.drive('A', 0);
  assert.equal(port.level('A'), 0); assert.equal(inputs.get('A'), 0);
  port.driver('A', 1, null);
  assert.equal(port.level('A'), 1, 'MCU output wins the observable level');
  port.drive('A', null); port.driver('A', null, null);
  assert.equal(port.level('A'), null, 'floating is null, never a made-up level');
  port.wirePull('A', 1);
  assert.equal(port.level('A'), 1);
});

test('timers run in time order, tighten the running step, and reject invalid delays', () => {
  const targets = []; const { port, advance } = bench({ retarget: (us) => targets.push(us) });
  const order = [];
  port.after(30, () => order.push('b')); port.after(10, () => order.push('a')); port.at(20, () => order.push('mid'));
  assert.deepEqual(targets, [30, 10, 20]);
  advance(40);
  assert.deepEqual(order, ['a', 'mid', 'b']);
  assert.throws(() => port.after(NaN, () => {}), /invalid simulation delay/);
});

test('power off releases every MCU driver and stops feeding inputs; power on replays them', () => {
  const boots = []; const { port, inputs } = bench({ boot: () => boots.push('boot') });
  port.driver('A', 1, null); port.drive('B', 0);
  port.powerOff();
  assert.equal(port.level('A'), null);
  port.drive('B', 1);
  inputs.delete('B');
  port.powerOn();
  assert.deepEqual(boots, ['boot']);
  assert.equal(inputs.get('B'), 1, 'external level is re-applied on boot');
});

/* ---------------- 电路合同 ---------------- */
test('circuit validation fails before anything runs, with the reason', async () => {
  const bad = (devices, extra = {}) => assert.rejects(loadCircuit({ devices, ...extra }), (e) => e.code === 'SIM_CIRCUIT_INVALID');
  await bad([{ id: 'x', type: 'nope' }]);
  await bad([{ id: 'x', type: 'led' }]);
  await bad([{ id: 'x', type: 'led', pins: { pin: 'D1', extra: 'D2' } }]);
  await bad([{ id: 'x', type: 'ws2812', pins: { din: 'D1' } }]);
  await bad([{ id: 'x', type: 'ws2812', pins: { din: 'D1' }, count: 0 }]);
  await bad([{ id: 'x', type: 'led', pins: { pin: 'D1' }, typo: 1 }]);
  await bad([{ id: 'x', type: 'led', pins: { pin: 'D1' } }, { id: 'x', type: 'led', pins: { pin: 'D2' } }]);
  await bad([{ id: 'x', type: 'led', pins: { pin: 'D1' } }], { stimuli: [{ device: 'x', action: 'press' }] });
  await bad([], { stimuli: [{ device: 'ghost', action: 'press' }] });
  await bad([], { expect: [{ device: 'ghost', path: 'a', equals: 1 }] });
});

test('stimulus times accept numbers as milliseconds and duration strings', async () => {
  const c = await loadCircuit({ devices: [{ id: 'b', type: 'button', pins: { pin: 'D1' } }], stimuli: [{ at: '1.5s', device: 'b', action: 'press' }, { at: 20, power: false }] });
  assert.deepEqual(c.stimuli.map((s) => s.us), [20_000, 1_500_000]);
});

test('a device the engine cannot host fails with the exact gap', async () => {
  const circuit = await loadCircuit({ devices: [{ id: 's', type: 'servo', pins: { signal: 'D1' } }, { id: 'oled', type: 'ssd1306', pins: { sda: 'A', scl: 'B' } }] });
  const port = new McuPort({ engine: 'tiny', caps: ['gpio-out'], resolve: (n) => n, hw: { nowUs: () => 0 } });
  assert.throws(() => createWorld({ circuit, port }), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && e.details.gaps.length === 2);
});

test('the device catalogue is machine readable and complete', () => {
  const list = describeDevices();
  for (const type of ['button', 'analog', 'led', 'servo', 'ws2812', 'ssd1306', 'st7789', 'max7219', 'tm1637', 'ssd1680', 'hd44780', 'speaker', 'i2s-amp', 'i2s-mic', 'vc0706', 'i2c-regs', 'wifi-ap', 'ble-central']) {
    assert.ok(list.some((d) => d.type === type), type);
  }
});

test('check operators read a state path', () => {
  const report = { a: { state: { n: 5, s: 'hello', v: [1, 2], deep: { x: 1 } } } };
  const check = (e) => evaluateCheck({ device: 'a', ...e }, report).ok;
  assert.equal(check({ path: 'n', equals: 5 }), true);
  assert.equal(check({ path: 'n', near: [4, 2] }), true);
  assert.equal(check({ path: 'n', min: 6 }), false);
  assert.equal(check({ path: 'n', max: 5 }), true);
  assert.equal(check({ path: 's', matches: '^he' }), true);
  assert.equal(check({ path: 'v', equals: [1, 2] }), true);
  assert.equal(check({ path: 'deep.x', equals: 1 }), true);
  assert.equal(check({ path: 'missing', equals: 1 }), false);
  assert.equal(check({ path: 'n' }), false, 'no operator is never a pass');
});

/* ---------------- 灯带 / 舵机 / LED ---------------- */
test('switch actuator qualifies active pulses and measures them from the input edge', async () => {
  const b = await world({
    devices: [{ id: 'bz', type: 'switch-actuator', pins: { pin: 'A' }, kind: 'buzzer-active', activeLevel: 'low', minPulseUs: 1000 }],
    stimuli: [{ at: 4, device: 'bz', power: false }, { at: 8, device: 'bz', power: true }],
  });
  assert.deepEqual(b.state('bz'), { on: false, onCount: 0, onMs: 0, lastOnMs: null, longestOnMs: 0, totalOnMs: 0, lastOnAtMs: null, lastOffAtMs: null, intervals: [], intervalsDropped: 0, timing: 'controlled', unmodeled: 0 });
  b.port.driver('A', 0, null);
  b.advance(500);
  b.port.driver('A', 1, null);
  b.advance(1000);
  assert.equal(b.state('bz').onCount, 0, 'sub-threshold pulse never starts the device');
  b.port.driver('A', 0, null);
  b.advance(999);
  assert.equal(b.state('bz').on, false, 'pending pulse is still off');
  b.advance(1);
  assert.deepEqual(b.state('bz'), { on: true, onCount: 1, onMs: 1, lastOnMs: null, longestOnMs: 1, totalOnMs: 1, lastOnAtMs: 1.5, lastOffAtMs: null, intervals: [{ atMs: 1.5, ms: 1, ongoing: true }], intervalsDropped: 0, timing: 'controlled', unmodeled: 0 });
  b.advance(1500);
  assert.deepEqual(b.state('bz'), { on: false, onCount: 1, onMs: 0, lastOnMs: 2.5, longestOnMs: 2.5, totalOnMs: 2.5, lastOnAtMs: 1.5, lastOffAtMs: 4, intervals: [{ atMs: 1.5, ms: 2.5 }], intervalsDropped: 0, timing: 'controlled', unmodeled: 0 });
  b.advance(4500);
  assert.equal(b.state('bz').on, false, 'reapplying power starts a new qualification interval');
  b.advance(1500);
  b.port.driver('A', null, null);
  assert.deepEqual(b.state('bz'), { on: false, onCount: 2, onMs: 0, lastOnMs: 2, longestOnMs: 2.5, totalOnMs: 4.5, lastOnAtMs: 8, lastOffAtMs: 10, intervals: [{ atMs: 1.5, ms: 2.5 }, { atMs: 8, ms: 2 }], intervalsDropped: 0, timing: 'controlled', unmodeled: 0 });
});

test('LED and pin probes share elapsed-time accounting and exclude floating time', async () => {
  const b = await world({
    devices: [{ id: 'l', type: 'led', pins: { pin: 'A' }, activeLow: true }],
    probes: [
      { pin: 'A', path: 'totalHighMs' }, { pin: 'A', path: 'totalLowMs' },
      { pin: 'A', path: 'lastHighMs' }, { pin: 'A', path: 'lastLowMs' }, { pin: 'A', path: 'timing' },
    ],
  });
  b.advance(500);
  b.port.driver('A', 0, null);
  b.advance(3000);
  b.port.driver('A', null, null);
  b.advance(8000);
  b.port.driver('A', 1, null);
  b.advance(2000);
  b.port.driver('A', 0, null);
  b.advance(1000);
  const { on, onCount, totalOnMs, lastOnMs, longestOnMs, onMs, lastOnAtMs, lastOffAtMs, timing } = b.state('l');
  assert.deepEqual([on, onCount, totalOnMs, lastOnMs, longestOnMs, onMs, lastOnAtMs, lastOffAtMs, timing], [true, 2, 4, 3, 3, 1, 13.5, 3.5, 'controlled']);
  assert.deepEqual(b.w.probes().map((probe) => probe.values[0].value), [2, 4, 2, 3, 'controlled']);
});

test('MCU shutdown does not pulse a co-powered relay but a separately powered relay sees pin release', async () => {
  for (const power of [undefined, 'external']) {
    const b = bench();
    b.port.wirePull('A', 1);
    b.port.driver('A', 0, null);
    const events = [];
    const w = createWorld({ port: b.port, onEvent: (event) => events.push(event), circuit: await loadCircuit({
      devices: [{ id: 'relay', type: 'switch-actuator', kind: 'relay', activeLevel: 'high', power, pins: { pin: 'A' } }],
      stimuli: [{ at: 2, power: false }],
      expect: [{ device: 'relay', path: 'on', from: 1, to: 3, mode: 'ever', equals: true }],
    }) });
    b.advance(3000);
    assert.equal(w.checks()[0].ok, power === 'external');
    assert.equal(w.report().relay.state.onCount, power === 'external' ? 1 : 0);
    assert.deepEqual(events.filter((e) => e.kind === 'switch-actuator').map((e) => e.data.on), power === 'external' ? [true] : []);
  }
});

test('LED power changes publish off and on through the normal light event stream without GPIO transitions', async () => {
  const b = await world({
    devices: [{ id: 'led', type: 'led', pins: { pin: 'A' } }],
    stimuli: [{ at: 100, device: 'led', power: false }, { at: 200, device: 'led', power: true }],
  });
  b.port.driver('A', 1, null);
  b.advance(250_000);
  assert.deepEqual(b.events.filter((e) => e.kind === 'light').map(({ us, data }) => [us, data.on]), [[33_000, true], [133_000, false], [233_000, true]]);
  assert.equal(b.state('led').transitions, 1);
});

const wsBit = (b) => (b ? [[1, 0.8], [0, 0.45]] : [[1, 0.4], [0, 0.85]]);
const wsByte = (v) => Array.from({ length: 8 }, (_, i) => wsBit((v >> (7 - i)) & 1)).flat();

test('ws2812 decodes GRB by pulse width and latches only after the reset gap', async () => {
  const b = await world({ devices: [{ id: 's', type: 'ws2812', pins: { din: 'P' }, count: 2 }] });
  pulses(b, 'P', [...wsByte(0x10), ...wsByte(0x20), ...wsByte(0x30), ...wsByte(1), ...wsByte(2), ...wsByte(3)]);
  assert.deepEqual(b.state('s').pixels[0], [0, 0, 0], 'nothing shows before the latch');
  b.advance(60);
  assert.deepEqual(b.state('s').pixels, [[0x20, 0x10, 0x30], [2, 1, 3]]);
});

test('ws2812 prefix update keeps the tail; a bad pulse drops the frame and counts once', async () => {
  const b = await world({ devices: [{ id: 's', type: 'ws2812', pins: { din: 'P' }, count: 2 }] });
  pulses(b, 'P', [...wsByte(1), ...wsByte(2), ...wsByte(3), ...wsByte(4), ...wsByte(5), ...wsByte(6)]);
  b.advance(60);
  pulses(b, 'P', [...wsByte(9), ...wsByte(9), ...wsByte(9)]);
  b.advance(60);
  assert.deepEqual(b.state('s').pixels, [[9, 9, 9], [5, 4, 6]]);
  pulses(b, 'P', [[1, 8], [0, 1], [1, 8], [0, 1]]);
  b.advance(60);
  assert.equal(b.state('s').errors, 1);
  assert.deepEqual(b.state('s').pixels, [[9, 9, 9], [5, 4, 6]]);
});

test('ws2812 emitted pixel frames and state snapshots are independent deep copies', async () => {
  const b = await world({ devices: [{ id: 's', type: 'ws2812', pins: { din: 'P' }, count: 2 }] });
  pulses(b, 'P', [...wsByte(0x10), ...wsByte(0x20), ...wsByte(0x30), ...wsByte(1), ...wsByte(2), ...wsByte(3)]);
  b.advance(60);
  const state1 = b.state('s');
  pulses(b, 'P', [...wsByte(0xbb), ...wsByte(0xaa), ...wsByte(0xcc), ...wsByte(0x22), ...wsByte(0x11), ...wsByte(0x33)]);
  b.advance(60);
  pulses(b, 'P', [...wsByte(8), ...wsByte(7), ...wsByte(9)]);
  b.advance(60);
  const evs = b.events.filter((e) => e.device === 's' && e.kind === 'pixels');
  assert.equal(evs.length, 3);
  assert.deepEqual(evs[0].data.pixels, [[0x20, 0x10, 0x30], [2, 1, 3]], 'frame 1 preserved after later refreshes');
  assert.deepEqual(evs[1].data.pixels, [[0xaa, 0xbb, 0xcc], [0x11, 0x22, 0x33]], 'frame 2 preserved after prefix refresh');
  assert.deepEqual(evs[2].data.pixels, [[7, 8, 9], [0x11, 0x22, 0x33]], 'frame 3 keeps tail from frame 2');
  assert.deepEqual(state1.pixels, [[0x20, 0x10, 0x30], [2, 1, 3]], 'earlier state snapshot preserved');
  assert.notEqual(evs[0].data.pixels, evs[1].data.pixels);
  assert.notEqual(evs[1].data.pixels[1], evs[2].data.pixels[1], 'unchanged tail tuple is also copied');
  // Mutating received event or state snapshots must not poison internal state or sibling frames.
  evs[0].data.pixels[0][0] = 0xff;
  evs[2].data.pixels[1][2] = 0xff;
  state1.pixels[0][1] = 0xff;
  assert.deepEqual(b.state('s').pixels, [[7, 8, 9], [0x11, 0x22, 0x33]]);
  assert.deepEqual(evs[1].data.pixels, [[0xaa, 0xbb, 0xcc], [0x11, 0x22, 0x33]]);
  // Power loss clears live state without mutating cached historical events.
  b.w.send({ device: 's', power: false }); b.w.pump();
  assert.deepEqual(b.state('s').pixels, [[0, 0, 0], [0, 0, 0]]);
  assert.deepEqual(evs[1].data.pixels, [[0xaa, 0xbb, 0xcc], [0x11, 0x22, 0x33]]);
});

test('ws2812 4-channel GRBW decodes channel order and preserves historical frames', async () => {
  const b = await world({ devices: [{ id: 's', type: 'ws2812', pins: { din: 'P' }, count: 1, order: 'GRBW' }] });
  pulses(b, 'P', [...wsByte(0x22), ...wsByte(0x11), ...wsByte(0x33), ...wsByte(0x44)]);
  b.advance(60);
  pulses(b, 'P', [...wsByte(0x66), ...wsByte(0x55), ...wsByte(0x77), ...wsByte(0x88)]);
  b.advance(60);
  const evs = b.events.filter((e) => e.device === 's' && e.kind === 'pixels');
  assert.deepEqual(evs.map((e) => e.data.pixels), [[[0x11, 0x22, 0x33, 0x44]], [[0x55, 0x66, 0x77, 0x88]]]);
});

test('servo angle follows pulse width and reports detached after the signal stops', async () => {
  const b = await world({ devices: [{ id: 's', type: 'servo', pins: { signal: 'P' }, minUs: 1000, maxUs: 2000, range: 180 }] });
  for (let i = 0; i < 3; i++) pulses(b, 'P', [[1, 1500], [0, 18500]]);
  b.port.driver('P', 1, null);
  assert.equal(b.state('s').angle, 90);
  assert.equal(b.state('s').periodUs, 20000);
  b.setNow(b.now() + 200_000);
  assert.equal(b.state('s').attached, false);
  assert.equal(b.state('s').angle, null);
});

test('led separates steady level from PWM duty and honours active-low', async () => {
  const b = await world({ devices: [{ id: 'l', type: 'led', pins: { pin: 'P' }, activeLow: true }] });
  for (let i = 0; i < 4; i++) pulses(b, 'P', [[1, 250], [0, 750]]);
  b.port.driver('P', 1, null);
  const s = b.state('l');
  assert.equal(s.dutyPct, 75); assert.equal(s.frequencyHz, 1000); assert.equal(s.on, false);
});

/* 开机毛刺 + 很久之后的一次真实动作：上升—下降—上升凑齐了，但它们不是在重复 */
test('EdgeMeter: one rise-to-rise interval is only a candidate; two adjacent cycles of the same signal make a period', () => {
  const m = new EdgeMeter();
  m.edge(1, 30_000); m.edge(0, 30_005); m.edge(1, 2_110_000);
  assert.equal(m.periodUs, null, 'a boot glitch plus one later edge is not a period');
  assert.deepEqual([m.active(2_200_000), m.dutyPct(2_200_000), m.frequencyHz(2_200_000)], [false, null, 0]);
  m.edge(0, 2_610_000);
  assert.equal(m.dutyPct(2_700_000), null, 'still one interval: no duty');
  m.edge(1, 4_110_000);
  assert.deepEqual([m.periodUs, m.dutyPct(4_200_000), m.frequencyHz(4_200_000)], [2_000_000, 25, 0.5], 'the 0.5 s on / 1.5 s off pattern, once it repeats');
  assert.equal(m.dutyPct(4_110_000 + 3 * 2_000_000), null, 'no edge for 3 periods: stopped');
});

test('EdgeMeter: adjacent intervals 3x or more apart belong to different signals, in either order', () => {
  const slowThenBurst = new EdgeMeter();
  for (const [level, us] of [[1, 0], [0, 50_000], [1, 2_000_000], [0, 2_050_000], [1, 2_100_000]]) slowThenBurst.edge(level, us);
  assert.equal(slowThenBurst.periodUs, null, 'a quick double pulse after a long gap is not yet a 10 Hz signal');
  slowThenBurst.edge(0, 2_150_000); slowThenBurst.edge(1, 2_200_000);
  assert.equal(slowThenBurst.periodUs, 100_000, 'the burst repeats: now it is one');
  const burstThenGap = new EdgeMeter();
  for (const [level, us] of [[1, 0], [0, 500], [1, 1000], [0, 1500], [1, 2000]]) burstThenGap.edge(level, us);
  assert.equal(burstThenGap.periodUs, 1000);
  burstThenGap.edge(0, 2500); burstThenGap.edge(1, 900_000);
  assert.equal(burstThenGap.periodUs, null, 'the train stopped in between: the next edge starts over');
  burstThenGap.reset();
  assert.deepEqual([burstThenGap.intervalUs, burstThenGap.periodUs], [null, null]);
});

test('active-low buzzer: the pinMode glitch before the idle HIGH does not turn a steady LOW into a 0 % duty signal', async () => {
  const b = await world({ devices: [{ id: 'bz', type: 'led', pins: { pin: 'P' }, activeLow: true }] });
  /* 与真实固件同序：pinMode(OUTPUT) 先输出 0（蜂鸣器导通一下），5 us 后 digitalWrite(HIGH) 静音；2.11 s 报警开始，响 500 ms、停 1500 ms */
  const at = (us, level) => { b.setNow(us); b.port.driver('P', level, null); };
  const pwmState = () => {
    const { on, dutyPct, frequencyHz, transitions } = b.state('bz');
    return { on, dutyPct, frequencyHz, transitions };
  };
  at(30_000, 0); at(30_005, 1); at(2_110_000, 0);
  b.setNow(2_200_000);
  assert.deepEqual(pwmState(), { on: true, dutyPct: null, frequencyHz: 0, transitions: 3 }, 'driven LOW and held: steadily on');
  at(2_610_000, 1);
  b.setNow(3_000_000);
  assert.deepEqual([b.state('bz').on, b.state('bz').dutyPct], [false, null], 'one beep is not a pattern yet');
  at(4_110_000, 0);
  b.setNow(4_200_000);
  assert.deepEqual(pwmState(), { on: true, dutyPct: 25, frequencyHz: 0.5, transitions: 5 }, 'the beep repeats: its real pattern');
  at(4_610_000, 1);
  b.setNow(5_000_000);
  assert.deepEqual([b.state('bz').on, b.state('bz').dutyPct, b.state('bz').frequencyHz], [false, 25, 0.5]);
});

/* ---------------- 单色 OLED ---------------- */
const i2cWrite = (bus, address, bytes) => { bus.start(); const ack = bus.connect(address, true); for (const b of bytes) bus.write(b); bus.stop(); return ack; };
const oled = async (type = 'ssd1306', extra = {}) => { const b = await world({ devices: [{ id: 'o', type, pins: { sda: 'A', scl: 'B' }, ...extra }] }); return { ...b, bus: b.port.i2c[0], bits: () => Buffer.from(b.state('o').frame.data, 'base64') }; };

test('ssd1306 horizontal addressing wraps inside the column and page window', async () => {
  const o = await oled();
  i2cWrite(o.bus, 0x3c, [0x00, 0xa1, 0xc8, 0x20, 0x00, 0x21, 126, 127, 0x22, 0, 1]);
  i2cWrite(o.bus, 0x3c, [0x40, 0x01, 0x01, 0x01]);
  const bits = o.bits();
  assert.equal(bits[15] & 0x03, 0x03, 'row 0: columns 126, 127');
  assert.equal(bits[8 * 16 + 15] & 0x02, 0x02, 'row 8: wrapped to column 126 of page 1');
});

test('ssd1306 vertical addressing advances the page first; page mode stays on its page', async () => {
  const o = await oled();
  i2cWrite(o.bus, 0x3c, [0x00, 0xa1, 0xc8, 0x20, 0x01, 0x21, 0, 127, 0x22, 0, 7]);
  i2cWrite(o.bus, 0x3c, [0x40, 0x01, 0x01]);
  assert.equal(o.bits()[0] & 0x80, 0x80);
  assert.equal(o.bits()[8 * 16] & 0x80, 0x80, 'second byte lands on page 1, same column');
  i2cWrite(o.bus, 0x3c, [0x00, 0x20, 0x02, 0xb2, 0x00, 0x10]);
  i2cWrite(o.bus, 0x3c, [0x40, 0x01, 0x01]);
  assert.equal(o.bits()[16 * 16] & 0xc0, 0xc0, 'page 2, consecutive columns');
});

test('ssd1306 consumes scroll parameters so they cannot be mistaken for commands', async () => {
  const o = await oled();
  i2cWrite(o.bus, 0x3c, [0x00, 0x26, 0x00, 0xaf, 0x00, 0xaf, 0x00, 0xff, 0x2f]);
  assert.equal(o.state('o').on, false, 'the 0xAF inside scroll arguments must not turn the panel on');
  assert.equal(o.state('o').scrolling, true);
});

test('ssd1306 control byte Co=1 covers one byte; status read reflects display on/off', async () => {
  const o = await oled();
  i2cWrite(o.bus, 0x3c, [0x80, 0xaf, 0x80, 0xa7]);
  assert.equal(o.state('o').on, true); assert.equal(o.state('o').inverted, true);
  o.bus.start(); o.bus.connect(0x3c, false);
  assert.equal(o.bus.read(false) & 0x40, 0);
  o.bus.stop();
});

test('sh1106 has 132 RAM columns, an image offset of 2 and no wrap at the end', async () => {
  const o = await oled('sh1106');
  i2cWrite(o.bus, 0x3c, [0x00, 0xa1, 0xc8, 0xb0, 0x02, 0x10]);
  i2cWrite(o.bus, 0x3c, [0x40, 0x01]);
  assert.equal(o.bits()[0] & 0x80, 0x80, 'RAM column 2 is the first visible pixel');
  i2cWrite(o.bus, 0x3c, [0x00, 0x20, 0x00, 0xad, 0x8b]);
  assert.equal(o.state('o').on, false, 'SH1106 treats 0xAD as one-argument DC-DC, not as display on');
});

/* SSD1306 Rev 1.1 §9, SSD1315 Rev 1.1 Appendix IV, SSD1309 Rev 1.1 §9: the command tables differ in argument counts and opcodes. */
const unmodeledOf = (o) => o.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.command);

test('ssd1306 reports opcodes outside its command table and the unrendered scroll, then keeps decoding', async () => {
  const o = await oled();
  // D6h (zoom) and ADh (IREF) exist only on SSD1315; on SSD1306 each is one prohibited opcode and the next byte is a command.
  i2cWrite(o.bus, 0x3c, [0x00, 0xd6, 0xaf, 0x29, 0, 0, 0, 0, 1, 0x2f]);
  assert.equal(o.state('o').on, true, '0xAF after the unknown 0xD6 is a command');
  assert.deepEqual(unmodeledOf(o), [0xd6, 0x2f], '29h takes five arguments on SSD1306; 2Fh scrolling is not rendered');
  assert.equal(o.state('o').unmodeled, 2);
});

test('ssd1315 consumes IREF, fade, zoom and the seven-argument 29h; unrendered effects are unmodeled', async () => {
  const o = await oled('ssd1315');
  i2cWrite(o.bus, 0x3c, [0x00, 0xad, 0x10, 0x23, 0x00, 0xd6, 0x00]);
  assert.deepEqual(unmodeledOf(o), [], 'IREF and disabled fade / zoom change nothing on the frame');
  i2cWrite(o.bus, 0x3c, [0x00, 0x29, 0, 0, 0, 0, 1, 0xaf, 0xaf]);
  assert.equal(o.state('o').on, false, 'F and G (start / end column) of 29h are arguments on SSD1315');
  i2cWrite(o.bus, 0x3c, [0x00, 0x23, 0x30, 0xd6, 0x01, 0x2c, 0, 0, 1, 7, 0, 127, 0x18]);
  assert.deepEqual(unmodeledOf(o), [0x23, 0xd6, 0x2c, 0x18], 'blinking, zoom, content scroll; 18h is outside 10h~17h');
});

test('ssd1315 72x40 panel: RAM column 28 is the first visible column under A1 and the last under A0', async () => {
  const o = await oled('ssd1315', { width: 72, height: 40, xOffset: 28 });
  i2cWrite(o.bus, 0x3c, [0x00, 0xa1, 0xc8, 0xb0, 0x0c, 0x11]);
  i2cWrite(o.bus, 0x3c, [0x40, 0x01]);
  assert.equal(o.bits()[0] & 0x80, 0x80);
  i2cWrite(o.bus, 0x3c, [0x00, 0xa0]);
  assert.equal(o.bits()[8] & 0x01, 0x01, 'A0 maps column 28 to SEG28, the right edge of a centred 72-column panel');
  await assert.rejects(world({ devices: [{ id: 'o', type: 'ssd1315', pins: { sda: 'A', scl: 'B' }, width: 72, xOffset: 60 }] }), /does not fit the 128-column display RAM/);
});

test('ssd1309 has no charge-pump command and locks its interface with FDh', async () => {
  const o = await oled('ssd1309');
  i2cWrite(o.bus, 0x3c, [0x00, 0x8d, 0xaf]);
  assert.deepEqual(unmodeledOf(o), [0x8d], 'SSD1309 needs external VCC; 8Dh is not in its table');
  assert.equal(o.state('o').on, true, 'the byte after 8Dh is decoded as a command');
  i2cWrite(o.bus, 0x3c, [0x00, 0x26, 0, 0, 0, 7, 0, 0, 0xae]);
  assert.equal(o.state('o').on, true, '26h takes seven arguments on SSD1309');
  i2cWrite(o.bus, 0x3c, [0x00, 0xfd, 0x16, 0xae, 0xa7]);
  i2cWrite(o.bus, 0x3c, [0x40, 0xff]);
  assert.deepEqual([o.state('o').locked, o.state('o').on, o.state('o').inverted], [true, true, false], 'locked: commands ignored');
  assert.equal(o.bits().every((b) => b === 0), true, 'locked: memory access ignored');
  i2cWrite(o.bus, 0x3c, [0x00, 0xfd, 0x12, 0xae]);
  assert.deepEqual([o.state('o').locked, o.state('o').on], [false, false]);
});

test('device descriptions list the datasheet-verified chips of each controller model', () => {
  const chips = Object.fromEntries(describeDevices().map((d) => [d.type, d.chips]));
  assert.deepEqual([chips.ssd1306, chips['ssd1315-spi'], chips.ssd1309, chips.st7789], [['SSD1306'], ['SSD1315'], ['SSD1309'], ['ST7789V', 'ST7789V2', 'ST7789V3']]);
  assert.deepEqual(chips.led, []);
});

test('an unpowered I2C device does not ACK', async () => {
  const o = await oled();
  assert.equal(i2cWrite(o.bus, 0x3c, [0x00]), true);
  o.w.send({ device: 'o', power: false }); o.w.pump();
  assert.equal(i2cWrite(o.bus, 0x3c, [0x00]), false);
  assert.equal(o.w.report().o.powered, false);
});

/* ---------------- 彩屏 ---------------- */
const dcsBench = async (extra = {}) => {
  const b = await world({ devices: [{ id: 't', type: 'st7789', pins: { mosi: 'M', sck: 'S', dc: 'D' }, width: 4, height: 4, ...extra }] });
  const bus = b.port.spiBus('S', 'M');
  const cmd = (c, ...data) => { b.port.driver('D', 0, null); bus.transfer(c); b.port.driver('D', 1, null); for (const d of data) bus.transfer(d); };
  return { ...b, cmd, px: () => Buffer.from(b.state('t').frame.data, 'base64') };
};

test('st7789 RAMWR fills the window and wraps; COLMOD selects 16 or 18 bit', async () => {
  const d = await dcsBench();
  d.cmd(0x3a, 0x55); d.cmd(0x2a, 0, 1, 0, 2); d.cmd(0x2b, 0, 0, 0, 1);
  d.cmd(0x2c, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66);
  const px = d.px();
  assert.equal(px.readUInt16BE(2), 0x1122);
  assert.equal(px.readUInt16BE(4), 0x3344);
  assert.equal(px.readUInt16BE(4 * 2 + 2), 0x5566, 'third pixel wrapped to the next row of the window');
  d.cmd(0x3a, 0x66); d.cmd(0x2a, 0, 0, 0, 0); d.cmd(0x2b, 0, 0, 0, 0);
  d.cmd(0x2c, 0xf8, 0xfc, 0xf8);
  assert.equal(d.px().readUInt16BE(0), 0xffff, 'RGB666 full white folds to RGB565 full white');
});

test('st7789 MADCTL mirror and swap change where pixels land; state flags are reported, not baked in', async () => {
  const d = await dcsBench();
  d.cmd(0x3a, 0x55); d.cmd(0x36, 0x20); d.cmd(0x21); d.cmd(0x11); d.cmd(0x29);
  d.cmd(0x2a, 0, 0, 0, 0); d.cmd(0x2b, 0, 1, 0, 1);
  d.cmd(0x2c, 0xab, 0xcd);
  assert.equal(d.px().readUInt16BE(2), 0xabcd, 'MV: column drives Y, page drives X');
  assert.deepEqual(['on', 'sleep', 'inverted'].map((k) => d.state('t')[k]), [true, false, true]);
});

test('st7789 mount flips map memory to the panel', async () => {
  const d = await dcsBench({ mount: 'flip-xy', width: 240, height: 320 });
  d.cmd(0x3a, 0x55); d.cmd(0x2a, 0, 239, 0, 239); d.cmd(0x2b, 1, 63, 1, 63);
  d.cmd(0x2c, 0x12, 0x34);
  assert.equal(d.px().readUInt16BE(0), 0x1234, 'bottom-right memory corner is the panel origin');
});

test('ili9341 and gc9a01 default to flip-x mount while st7789 and ili9488 stay normal', async () => {
  const desc = Object.fromEntries(describeDevices().map((d) => [d.type, d]));
  assert.equal(desc.ili9341.params.mount.default, 'flip-x');
  assert.equal(desc.gc9a01.params.mount.default, 'flip-x');
  assert.equal(desc.st7789.params.mount.default, 'normal');
  assert.equal(desc.ili9488.params.mount.default, 'normal');

  const d = await dcsBench({ type: 'ili9341', width: 240, height: 320 });
  const at = (x, y) => d.px().readUInt16BE((y * 240 + x) * 2);
  const put1 = (col, row, word) => {
    d.cmd(0x2a, col >> 8, col & 0xff, col >> 8, col & 0xff);
    d.cmd(0x2b, row >> 8, row & 0xff, row >> 8, row & 0xff);
    d.cmd(0x2c, word >> 8, word & 0xff);
  };
  d.cmd(0x3a, 0x55);
  // Rotation 0: MADCTL = MX | BGR (0x48) -> upright left-to-right portrait.
  d.cmd(0x36, 0x48);
  put1(10, 20, 0xf800); put1(11, 20, 0x07e0); put1(10, 21, 0x001f);
  assert.deepEqual([at(10, 20), at(11, 20), at(10, 21), at(229, 20)], [0xf800, 0x07e0, 0x001f, 0x0000]);
  assert.equal(d.state('t').bgr, true);
  // Rotation 1: MADCTL = MV | BGR (0x28) -> 90 deg CW (origin at top-right of portrait panel).
  d.cmd(0x36, 0x28);
  put1(0, 0, 0x1111); put1(1, 0, 0x2222); put1(0, 1, 0x3333);
  assert.deepEqual([at(239, 0), at(239, 1), at(238, 0)], [0x1111, 0x2222, 0x3333]);
  // Rotation 2: MADCTL = MY | BGR (0x88) -> 180 deg (origin at bottom-right).
  d.cmd(0x36, 0x88);
  put1(0, 0, 0x4444); put1(1, 0, 0x5555); put1(0, 1, 0x6666);
  assert.deepEqual([at(239, 319), at(238, 319), at(239, 318)], [0x4444, 0x5555, 0x6666]);
  // Rotation 3: MADCTL = MX | MY | MV | BGR (0xE8) -> 270 deg CW (origin at bottom-left).
  d.cmd(0x36, 0xe8);
  put1(0, 0, 0x7777); put1(1, 0, 0x8888); put1(0, 1, 0x9999);
  assert.deepEqual([at(0, 319), at(0, 318), at(1, 319)], [0x7777, 0x8888, 0x9999]);

  // Explicit mount:'normal' override restores 1:1 GRAM-to-panel mapping.
  const raw = await dcsBench({ type: 'ili9341', width: 4, height: 4, mount: 'normal' });
  raw.cmd(0x3a, 0x55); raw.cmd(0x2a, 0, 0, 0, 0); raw.cmd(0x2b, 0, 0, 0, 0); raw.cmd(0x2c, 0xab, 0xcd);
  assert.equal(raw.px().readUInt16BE(0), 0xabcd);
});

/* ---------------- MAX7219 ---------------- */
test('max7219 cascade: the last word shifted in belongs to the first chip; LOAD latches all', async () => {
  const b = await world({ devices: [{ id: 'm', type: 'max7219', pins: { mosi: 'M', sck: 'S', cs: 'C' }, count: 2 }] });
  const bus = b.port.spiBus('S', 'M');
  const send = (...bytes) => { b.port.driver('C', 0, null); for (const x of bytes) bus.transfer(x); b.port.driver('C', 1, null); };
  send(0x0c, 1, 0x0c, 1); send(0x0b, 7, 0x0b, 7);
  send(0x01, 0xaa, 0x02, 0x55);
  const [first, second] = b.state('m').modules;
  assert.equal(first.segments[1], 0x55); assert.equal(second.segments[0], 0xaa);
});

test('max7219 Code B, scan limit, shutdown and test mode all shape the output', async () => {
  const b = await world({ devices: [{ id: 'm', type: 'max7219', pins: { mosi: 'M', sck: 'S', cs: 'C' } }] });
  const bus = b.port.spiBus('S', 'M');
  const reg = (r, v) => { b.port.driver('C', 0, null); bus.transfer(r); bus.transfer(v); b.port.driver('C', 1, null); };
  const seg = () => b.state('m').modules[0].segments;
  reg(1, 3);
  assert.equal(seg()[0], 0, 'shutdown blanks everything');
  reg(0x0c, 1); reg(0x09, 1); reg(0x0b, 0);
  assert.equal(seg()[0], 0x79, 'digit 3 in Code B');
  reg(2, 0x7f);
  assert.equal(seg()[1], 0, 'beyond the scan limit');
  reg(0x0f, 1);
  assert.deepEqual(seg(), new Array(8).fill(0xff));
});

/* ---------------- TM1637 ---------------- */
/* 照 avishorp TM1637Display 的位序列当 MCU：拉低 = pinMode(OUTPUT)（输出寄存器为 0），释放 = pinMode(INPUT)，高电平来自模块上拉 */
function tm1637Master(pinMode, read, clk, dio) {
  const start = () => pinMode(dio, true);
  const stop = () => { pinMode(dio, true); pinMode(clk, false); pinMode(dio, false); };
  /* 第 9 个时钟：CLK 低时释放 DIO，CLK 高时读应答，读到 0 就先自己拉住 DIO 再拉低 CLK（库原样） */
  const ack = () => {
    pinMode(clk, true); pinMode(dio, false);
    pinMode(clk, false);
    const level = read(dio);
    if (level === 0) pinMode(dio, true);
    pinMode(clk, true);
    return level;
  };
  const writeByte = (b) => {
    for (let i = 0; i < 8; i++) { pinMode(clk, true); pinMode(dio, !((b >> i) & 1)); pinMode(clk, false); }
    return ack();
  };
  /* 读键字节：DIO 释放，CLK 高时读，低位先行 */
  const readByte = () => {
    let value = 0;
    pinMode(dio, false);
    for (let i = 0; i < 8; i++) { pinMode(clk, true); pinMode(clk, false); value |= (read(dio) === 1 ? 1 : 0) << i; }
    return { value, ack: ack() };
  };
  /* 一个事务：开始、逐字节写、结束；返回每个字节第 9 个时钟读到的 DIO */
  const txn = (...bytes) => { start(); const acks = bytes.map(writeByte); stop(); return acks; };
  return { start, stop, writeByte, readByte, txn, setSegments: (segs, pos = 0, control = 0x8f) => [txn(0x40), txn(0xc0 + pos, ...segs), txn(control)] };
}

const tm1637Bench = async (extra = {}, stimuli = []) => {
  const b = await world({ devices: [{ id: 'd', type: 'tm1637', pins: { clk: 'CLK', dio: 'DIO' }, ...extra }], stimuli });
  const m = tm1637Master((pin, low) => b.port.driver(pin, low ? 0 : null, null), (pin) => b.port.level(pin), 'CLK', 'DIO');
  return { ...b, m };
};

test('tm1637: the library write sequence (data command, address + 4 bytes, display control) shows 12:34 and every byte is ACKed', async () => {
  const b = await tm1637Bench();
  assert.deepEqual([b.port.level('CLK'), b.port.level('DIO')], [1, 1], 'module pull-ups hold both lines high');
  assert.deepEqual(b.m.setSegments([0x06, 0x5b | 0x80, 0x4f, 0x66]), [[0], [0, 0, 0, 0, 0], [0]]);
  assert.equal(b.port.level('DIO'), 1, 'the chip released DIO after the 9th clock; the bus is idle');
  const s = b.state('d');
  assert.deepEqual(s.segments, [0x06, 0xdb, 0x4f, 0x66]);
  assert.deepEqual(s.glyphs, ['1', '2', '3', '4']);
  assert.deepEqual([s.colon, s.text], [true, '12:34']);
  assert.deepEqual([s.on, s.brightness, s.pulse], [true, 7, '14/16']);
  assert.deepEqual([s.writes, s.acks, s.address], [4, 7, 0xc4]);
  b.m.setSegments([0x3f, 0x3f], 2, 0x8a);
  const t = b.state('d');
  assert.deepEqual([t.text, t.brightness, t.pulse], ['12:00', 2, '4/16'], 'address C2H starts at GRID3; GRID1..2 keep their data');
  b.m.txn(0x80);
  const off = b.state('d');
  assert.deepEqual([off.on, off.text, off.brightness], [false, '12:00', 0], 'display off does not rewrite the display registers');
});

test('tm1637: fixed-address mode, addresses beyond C5H ignored, auto-increment stops at GRID6', async () => {
  const b = await tm1637Bench({ digits: 6, points: 'none' });
  b.m.txn(0x44); b.m.txn(0xc3, 0x7f); b.m.txn(0xc0, 0x06);
  assert.equal(b.state('d').text, '1  8  ');
  assert.equal(b.state('d').mode.autoIncrement, false);
  b.m.txn(0xc0, 0x5b, 0x4f);
  assert.equal(b.state('d').text, '3  8  ', 'fixed address: both bytes land on C0H');
  b.m.txn(0xc6, 0x77);
  assert.equal(b.state('d').writes, 4, 'C6H and above: data ignored');
  b.m.txn(0x40); b.m.txn(0xc4, 0x66, 0x6d, 0x7d);
  const s = b.state('d');
  assert.deepEqual([s.text, s.writes, s.address], ['3  845', 6, 0xc6], 'the third byte ran past C5H and was dropped');
  assert.equal(s.colon, undefined); assert.equal(s.dots, undefined);
});

test('tm1637: STOP inside a byte discards it, earlier bytes stay; a reserved data command changes nothing', async () => {
  const b = await tm1637Bench();
  const pin = (p, low) => b.port.driver(p, low ? 0 : null, null);
  b.m.setSegments([0x06, 0x06, 0x06, 0x06]);
  b.m.start(); b.m.writeByte(0xc0); b.m.writeByte(0x3f);
  for (let i = 0; i < 4; i++) { pin('CLK', true); pin('DIO', true); pin('CLK', false); }
  b.m.stop();
  assert.equal(b.state('d').text, '0111', 'the completed byte was written, the half byte was not');
  b.m.txn(0x41);
  assert.equal(b.state('d').mode.write, true);
  b.m.txn(0xc1, 0x3f);
  assert.equal(b.state('d').text, '0011');
});

test('tm1637: key read answers 1111_1111 (no key) with ACK, and leaves the display registers alone', async () => {
  const b = await tm1637Bench();
  b.m.setSegments([0x3f, 0x3f, 0x3f, 0x3f]);
  b.m.start();
  assert.equal(b.m.writeByte(0x42), 0);
  assert.deepEqual(b.m.readByte(), { value: 0xff, ack: 0 });
  b.m.stop();
  b.m.txn(0xc0, 0x06);
  const s = b.state('d');
  assert.deepEqual([s.mode.write, s.text, s.writes], [false, '0000', 4], 'read mode: data after an address command is not written');
});

test('tm1637: decimal points, unknown glyphs in the private-use area, segments events', async () => {
  const b = await tm1637Bench({ points: 'decimal' });
  b.m.setSegments([0x86, 0x3f, 0x67, 0x40]);
  const s = b.state('d');
  assert.deepEqual(s.dots, [true, false, false, false]);
  assert.equal(s.text, '1.0-');
  b.advance(40_000);
  const ev = b.events.filter((e) => e.kind === 'segments');
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].data, { on: true, brightness: 7, pulse: '14/16', segments: [0x86, 0x3f, 0x67, 0x40], glyphs: ['1', '0', '', '-'], dots: [true, false, false, false], text: '1.0-' });
  b.advance(40_000);
  assert.equal(b.events.filter((e) => e.kind === 'segments').length, 1, 'unchanged content is not republished');
});

test('tm1637: module power off drops the pull-ups and the registers; power on starts blank with the display off', async () => {
  const b = await tm1637Bench({}, [{ at: '1ms', device: 'd', power: false }, { at: '2ms', device: 'd', power: true }]);
  b.m.setSegments([0x06, 0x06, 0x06, 0x06]);
  b.advance(1500);
  assert.equal(b.port.level('DIO'), null, 'nothing pulls the lines without module power');
  b.advance(1000);
  const s = b.state('d');
  assert.deepEqual([b.port.level('DIO'), s.on, s.segments, s.address], [1, false, [0, 0, 0, 0], 0xc0]);
  b.m.setSegments([0x06, 0x06, 0x06, 0x06]);
  assert.equal(b.state('d').text, '1111');
});

test('tm1637 without module pull-ups: released lines float and nothing is clocked in', async () => {
  const b = await tm1637Bench({ pullups: false });
  assert.equal(b.port.level('DIO'), null);
  b.m.setSegments([0x06, 0x06, 0x06, 0x06]);
  assert.deepEqual([b.state('d').writes, b.state('d').acks], [0, 0]);
});

test('tm1637 through the ESP hostlink: pinMode frames clock it, digitalRead (G) sees the ACK', async () => {
  const e = espBench();
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', type: 'tm1637', pins: { clk: 'GPIO4', dio: 'GPIO5' } }] }), port: e.port });
  const gpio = (pin) => Number(pin.slice(4));
  /* 库的构造函数：两脚 INPUT，再把输出寄存器写 0；之后只切 pinMode（ESP32 的 OUTPUT = 3、INPUT = 1） */
  for (const n of [4, 5]) { e.hostlink.feed(e.line('P', n, 1)); e.hostlink.feed(e.line('L', n, 0)); }
  const m = tm1637Master(
    (pin, low) => e.hostlink.feed(e.line('P', gpio(pin), low ? 3 : 1)),
    (pin) => { e.hostlink.feed(e.line('G', gpio(pin))); return Number.parseInt(e.written.at(-1).slice(1), 16); },
    'GPIO4', 'GPIO5',
  );
  assert.deepEqual(m.setSegments([0x3f, 0x06 | 0x80, 0x5b, 0x4f]), [[0], [0, 0, 0, 0, 0], [0]]);
  assert.equal(w.report().d.state.text, '01:23');
});

/* ---------------- SPI 监视器 ---------------- */
const spiMonitorBench = async (devices) => {
  const b = await world({ devices });
  const bus = b.port.spiBus('S', 'M');
  const select = (cs, on) => b.port.driver(cs, on ? 0 : 1, null);
  const txn = (cs, bytes, facts = {}) => { select(cs, true); const back = bytes.map((x) => bus.transfer(x, facts)); select(cs, false); return back; };
  return { ...b, bus, select, txn };
};

test('spi-monitor: CS low..high is one transaction; first bytes are counted as commands; bare CS toggles are not transactions', async () => {
  const b = await spiMonitorBench([{ id: 'flash', type: 'spi-monitor', pins: { mosi: 'M', sck: 'S', cs: 'C' } }]);
  b.select('C', true); b.select('C', false);
  b.setNow(100); b.txn('C', [0x9f, 0x00, 0x00]);
  b.setNow(200); b.txn('C', [0x03, 0x00, 0x10, 0x00]);
  b.setNow(300); b.txn('C', [0x9f]);
  const s = b.state('flash');
  assert.deepEqual([s.transactions, s.bytes, s.emptySelects, s.selected], [3, 8, 1, false]);
  assert.deepEqual(s.commands, { '0x9f': 2, '0x03': 1 });
  assert.deepEqual(s.recent[1], { at: 200, us: 200, mosi: [0x03, 0x00, 0x10, 0x00], miso: null, length: 4, truncated: false, mode: null });
  assert.deepEqual(s.last.mosi, [0x9f]);
  assert.equal(b.events.filter((e) => e.kind === 'transaction').length, 3);
  assert.equal(b.w.report().flash.level, 'interface', 'a bus monitor only ever proves the interface');
  assert.equal(describeDevices().find((d) => d.type === 'spi-monitor').level, 'interface');
  assert.equal(describeDevices().find((d) => d.type === 'i2c-monitor').level, 'interface');
});

test('spi-monitor: each monitor only sees bytes while its own CS is asserted; a modelled device on the same CS keeps answering', async () => {
  const b = await spiMonitorBench([
    { id: 'baro', type: 'bmp280-spi', pins: { mosi: 'M', sck: 'S', cs: 'C1', miso: 'I' } },
    { id: 'tap', type: 'spi-monitor', pins: { mosi: 'M', sck: 'S', cs: 'C1', miso: 'I' } },
    { id: 'other', type: 'spi-monitor', pins: { mosi: 'M', sck: 'S', cs: 'C2' } },
  ]);
  b.select('C1', false); b.select('C2', false);
  const id = b.txn('C1', [0xd0, 0x00], { duplex: true });
  assert.equal(id[1], 0x58, 'BMP280 chip id still reaches the MCU');
  b.txn('C2', [0xaa, 0x55], { duplex: true });
  assert.deepEqual(b.state('tap').last.miso, [0xff, 0x58], 'the monitor records what the MCU really read back');
  assert.deepEqual(b.state('tap').commands, { '0xd0': 1 });
  assert.deepEqual([b.state('other').transactions, b.state('other').last.mosi], [1, [0xaa, 0x55]]);
  b.bus.transfer(0x11);
  assert.equal(b.state('tap').bytes + b.state('other').bytes, 4, 'bytes with no CS asserted belong to nobody');
});

test('spi-monitor: reply drives MISO with a fixed byte only when wired; write-only transfers record no MISO', async () => {
  const b = await spiMonitorBench([{ id: 'x', type: 'spi-monitor', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' }, reply: 0xa5 }]);
  assert.deepEqual(b.txn('C', [0x9f, 0x00], { duplex: true }), [0xa5, 0xa5]);
  assert.deepEqual(b.state('x').last.miso, [0xa5, 0xa5]);
  b.txn('C', [0x01, 0x02], { duplex: false });
  assert.equal(b.state('x').last.miso, null, 'MISO that never reached the firmware is not reported as read');
  const quiet = await spiMonitorBench([{ id: 'q', type: 'spi-monitor', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' } }]);
  assert.deepEqual(quiet.txn('C', [0x9f], { duplex: true }), [0xff], 'without reply the bus idles high, exactly as if nothing were connected');
  await assert.rejects(world({ devices: [{ id: 'bad', type: 'spi-monitor', pins: { mosi: 'M', sck: 'S', cs: 'C' }, reply: 1 }] }), (e) => e.code === 'SIM_CIRCUIT_INVALID' && /miso/.test(e.message));
});

/* MISO 只有接上才能把器件的字节交回 MCU：同一笔读 ID 的事务，接了 miso 读到芯片 ID，没接时 MCU 只看到总线空闲电平 0xFF */
test('SPI models reach the MCU only through a wired miso; unwired, the read sees the idle bus', async () => {
  const cases = [
    { type: 'bmp280-spi', read: [0xd0, 0x00], id: 0x58 },
    { type: 'bme280-spi', read: [0xd0, 0x00], id: 0x60 },
    { type: 'bme680-spi', read: [0xd0, 0x00], id: 0x61 },
    { type: 'mfrc522', read: [0x80 | (0x37 << 1), 0x00], id: 0x92 },
  ];
  for (const { type, read, id } of cases) {
    const wired = await spiMonitorBench([{ id: 'x', type, pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' } }]);
    assert.equal(wired.txn('C', read, { duplex: true })[1], id, `${type} with miso`);
    const bare = await spiMonitorBench([{ id: 'x', type, pins: { mosi: 'M', sck: 'S', cs: 'C' } }]);
    assert.deepEqual(bare.txn('C', read, { duplex: true }), [0xff, 0xff], `${type} without miso`);
  }
});

test('spi-monitor: the MCU mode is recorded per transaction and compared with the expected mode', async () => {
  const b = await spiMonitorBench([{ id: 'm', type: 'spi-monitor', pins: { mosi: 'M', sck: 'S', cs: 'C' }, mode: 0 }]);
  b.txn('C', [0x01], { mode: 0 });
  b.txn('C', [0x02], { mode: 3 });
  b.txn('C', [0x03]);
  const s = b.state('m');
  assert.deepEqual(s.recent.map((t) => [t.mode, t.modeOk]), [[0, true], [3, false], [null, true]]);
  assert.deepEqual(s.mode, { expected: 0, observed: 3, mismatches: 1 });
});

test('spi-monitor: long transactions keep the first maxBytes and the true length; an open transaction is visible; power loss closes it', async () => {
  const b = await spiMonitorBench([{ id: 'm', type: 'spi-monitor', pins: { mosi: 'M', sck: 'S', cs: 'C' }, maxBytes: 2, keep: 1 }]);
  b.txn('C', [1, 2, 3, 4]);
  assert.deepEqual([b.state('m').last.mosi, b.state('m').last.length, b.state('m').last.truncated], [[1, 2], 4, true]);
  b.select('C', true); b.bus.transfer(7);
  assert.deepEqual([b.state('m').selected, b.state('m').open.mosi], [true, [7]]);
  b.w.send({ device: 'm', power: false }); b.w.pump();
  assert.deepEqual([b.state('m').transactions, b.state('m').recent.length, b.state('m').last.mosi], [2, 1, [7]]);
  b.bus.transfer(8);
  assert.equal(b.state('m').bytes, 5, 'an unpowered monitor sees nothing');
});

test('ESP shim: the SPI pin frame carries the mode; synchronous transfers return MISO, write-only frames do not', async () => {
  const hw = { nowUs: () => 0, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const written = [];
  const { port, hostlink } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: (b) => written.push(Buffer.from(b).toString()), onConsole: () => {} });
  port.powered = true;
  const send = (op, payload) => hostlink.feed(`\x1e${op}${Buffer.from(payload).toString('hex')}\n`);
  const circuit = await loadCircuit({ devices: [{ id: 'm', type: 'spi-monitor', pins: { mosi: 'GPIO11', sck: 'GPIO10', cs: 'GPIO12', miso: 'GPIO2' }, reply: 0x3c, mode: 0 }] });
  const w = createWorld({ circuit, port });
  send('P', [12, 2]); send('L', [12, 1]);
  send('S', [11, 2, 10, 3]);
  send('L', [12, 0]); send('t', [0x9f, 0x00]); send('s', [0x01]); send('L', [12, 1]);
  assert.equal(written.at(-1).slice(1).trim(), '3c3c');
  assert.deepEqual(w.report().m.state.last, { at: 0, us: 0, mosi: [0x9f, 0x00, 0x01], miso: [0x3c, 0x3c, null], length: 3, truncated: false, mode: 3, modeOk: false });
  assert.throws(() => send('S', [11, 2, 10]), /invalid SPI pin frame/);
});

test('RP2040: a 16-bit PL022 frame reaches the byte bus as two wire-order bytes with the SPI mode', () => {
  const got = [];
  const bus = { transfer: (b, facts) => { got.push([b, facts.mode, facts.duplex]); return b ^ 0xff; } };
  assert.equal(spiFrame(bus, { dataBits: 16, spiMode: 2 }, 0xabcd), 0x5432);
  assert.deepEqual(got, [[0xab, 2, true], [0xcd, 2, true]]);
  got.length = 0;
  assert.equal(spiFrame(bus, { dataBits: 8, spiMode: 0 }, 0x12), 0xed);
  assert.deepEqual(got, [[0x12, 0, true]]);
});

/* ---------------- 电子纸 ---------------- */
test('ssd1680 RAM writes do not reach the panel until refresh; BUSY covers it; ink survives power loss', async () => {
  const b = await world({ devices: [{ id: 'e', type: 'ssd1680', pins: { mosi: 'M', sck: 'S', dc: 'D', busy: 'B' }, width: 8, height: 2, refreshMs: 100, power: 'external' }] });
  const bus = b.port.spiBus('S', 'M');
  const cmd = (c, ...data) => { b.port.driver('D', 0, null); bus.transfer(c); b.port.driver('D', 1, null); for (const d of data) bus.transfer(d); };
  const panel = () => Buffer.from(b.state('e').bw.data, 'base64');
  cmd(0x24, 0x00, 0x0f);
  assert.deepEqual([...panel()], [0xff, 0xff]);
  cmd(0x20);
  assert.equal(b.port.level('B'), 1); assert.deepEqual([...panel()], [0xff, 0xff]);
  b.advance(100_000);
  assert.equal(b.port.level('B'), 0); assert.deepEqual([...panel()], [0x00, 0x0f]);
  b.w.send({ device: 'e', power: false }); b.w.pump();
  b.w.send({ device: 'e', power: true }); b.w.pump();
  assert.deepEqual([...panel()], [0x00, 0x0f]);
  cmd(0x10, 0x01); cmd(0x24, 0xaa); cmd(0x20);
  assert.equal(b.state('e').sleeping, true, 'deep sleep ignores everything until reset');
});

test('ssd1680 data entry mode decrements and wraps inside the window', async () => {
  const b = await world({ devices: [{ id: 'e', type: 'ssd1680', pins: { mosi: 'M', sck: 'S', dc: 'D', busy: 'B' }, width: 16, height: 2, refreshMs: 0 }] });
  const bus = b.port.spiBus('S', 'M');
  const cmd = (c, ...data) => { b.port.driver('D', 0, null); bus.transfer(c); b.port.driver('D', 1, null); for (const d of data) bus.transfer(d); };
  cmd(0x11, 0x01); cmd(0x44, 0, 1); cmd(0x45, 1, 0, 0, 0); cmd(0x4e, 0); cmd(0x4f, 1, 0);
  cmd(0x24, 1, 2, 3, 4);
  cmd(0x20); b.advance(1);
  assert.deepEqual([...Buffer.from(b.state('e').bw.data, 'base64')], [3, 4, 1, 2]);
});

/* ---------------- 字符屏 ---------------- */
test('hd44780 starts in 8-bit mode, switches to 4-bit, wraps DDRAM into the second line', async () => {
  const b = await world({ devices: [{ id: 'l', type: 'hd44780-i2c', pins: { sda: 'A', scl: 'B' }, columns: 8, rows: 2 }] });
  const bus = b.port.i2c[0];
  const nibble = (rs, n) => { for (const e of [4, 0]) i2cWrite(bus, 0x27, [(n << 4) | e | (rs ? 1 : 0) | 8]); };
  const byte = (rs, v) => { nibble(rs, v >> 4); nibble(rs, v & 15); };
  nibble(0, 3); nibble(0, 3); nibble(0, 3); nibble(0, 2);
  byte(0, 0x28); byte(0, 0x0c);
  for (const c of 'AB') byte(1, c.charCodeAt(0));
  byte(0, 0xc0);
  byte(1, 'x'.charCodeAt(0));
  const s = b.state('l');
  assert.deepEqual(s.lines, ['AB      ', 'x       ']);
  assert.equal(s.on, true); assert.equal(s.backlight, true);
  byte(0, 0x80 | 0x27); byte(1, 'Z'.charCodeAt(0)); byte(1, 'Y'.charCodeAt(0));
  assert.equal(b.state('l').lines[1][0], 'Y', 'address 0x27 rolls over to 0x40');
});

/* ---------------- 串口摄像头 ---------------- */
test('vc0706 answers over a UART link, serves the frozen buffer window, and never invents image data', async () => {
  const b = await world({ devices: [{ id: 'c', type: 'vc0706', pins: { tx: 'T', rx: 'R' } }] });
  const link = b.port.uart[0]; const out = [];
  link.feed = (x) => { out.push(x); return true; };
  const say = (...bytes) => { for (const x of bytes) link.fromMcu(x); b.advance(5_000); };
  say(0x56, 0, 0x11, 0x01);
  assert.ok(Buffer.from(out).includes('VC0703'), 'version command tolerates the length byte drivers send with no payload');
  out.length = 0;
  say(0x56, 0, 0x34, 0x01, 0x00);
  assert.deepEqual(out.slice(5), [0, 0, 0, 0], 'no frame injected, length is 0');
  b.w.send({ device: 'c', action: 'frame', data: Buffer.from('JPEGDATA').toString('base64') }); b.w.pump();
  say(0x56, 0, 0x36, 0x01, 0x00);
  b.w.send({ device: 'c', action: 'frame', data: Buffer.from('OTHER').toString('base64') }); b.w.pump();
  out.length = 0;
  say(0x56, 0, 0x32, 0x0c, 0, 0x0a, 0, 0, 0, 1, 0, 0, 0, 3, 0, 0);
  b.advance(50_000);
  assert.equal(Buffer.from(out).toString('latin1').includes('PEG'), true, 'reads the frozen frame at the requested offset');
  assert.equal(b.state('c').frozen, true);
});

/* ---------------- 音频 ---------------- */
test('PCM sink integrates level over time, removes DC and never stalls on sample boundaries', () => {
  const blocks = [];
  const sink = new PcmSink({ rate: 48000, onBlock: (pcm) => blocks.push(Array.from(pcm)) });
  let us = 0;
  for (let i = 0; i < 400; i++) { sink.edge(i % 2, us); us += 500; }
  sink.advance(us);
  assert.equal(sink.samples, Math.floor((us * 48000) / 1e6));
  assert.ok(sink.peak > 16000);
  const tail = blocks.flat().slice(-200);
  assert.ok(Math.abs(tail.reduce((a, b) => a + b, 0) / tail.length) < 2000, 'DC is removed');
});

test('i2s-amp decodes Philips framing from pins, one BCLK after the WS edge', async () => {
  const b = await world({ devices: [{ id: 'a', type: 'i2s-amp', pins: { bclk: 'C', ws: 'W', din: 'D' }, blockSamples: 16 }] });
  const clockWord = (word, ws, bits = 16) => {
    for (let i = bits - 1; i >= 0; i--) {
      b.port.driver('C', 0, null);
      b.port.driver('W', i === 0 ? (ws ? 0 : 1) : ws, null);
      b.port.driver('D', (word >> i) & 1, null);
      b.setNow(b.now() + 1);
      b.port.driver('C', 1, null);
      b.setNow(b.now() + 1);
    }
  };
  b.port.driver('W', 1, null); clockWord(0, 1);
  for (const v of [0x1234, 0x5678]) { clockWord(v, 0); clockWord(0, 1); }
  clockWord(0x0abc, 0); clockWord(0, 1);
  assert.ok(b.state('a').samples >= 2);
  assert.equal(b.state('a').peak, 0x5678);
});

test('i2s hub converts between wire width and 16-bit samples in both directions', () => {
  const hub = new I2sHub(); const seen = [];
  hub.configure({ rate: 16000, bits: 32, channels: 1 });
  hub.onWrite((f) => seen.push(f));
  const raw = Buffer.alloc(4); raw.writeInt32LE(0x12340000);
  hub.write(raw);
  assert.deepEqual(seen[0].samples, [0x1234]);
  hub.onRead((n) => new Array(n).fill(-2));
  assert.equal(hub.read(4).readInt32LE(0), -2 << 16);
  hub.configure({ rate: 16000, bits: 16, channels: 2 });
  hub.onRead((n) => Array.from({ length: n }, (_, i) => 10 + i), 1);
  const stereo = hub.read(8);
  assert.deepEqual([stereo.readInt16LE(0), stereo.readInt16LE(2), stereo.readInt16LE(4), stereo.readInt16LE(6)], [0, 10, 0, 11], 'a mono mic occupies one slot; the other is silent');
});

/* ---------------- ESP 行协议 ---------------- */
function espBench() {
  let t = 0; const written = []; let serial = '';
  const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: (b) => written.push(Buffer.from(b).toString()), onConsole: (s) => { serial += s; } });
  port.powered = true;
  return { port, hostlink, written, serial: () => serial, setNow: (v) => { t = v; }, line: (op, ...bytes) => `\x1e${op}${Buffer.from(bytes).toString('hex')}\n` };
}

test('hostlink strips frames from the serial stream even when split across batches', () => {
  const e = espBench();
  const frame = e.line('L', 5, 1);
  e.hostlink.feed(`hel${frame.slice(0, 3)}`);
  assert.equal(e.serial(), 'hel');
  e.hostlink.feed(`${frame.slice(3)}lo\n`);
  assert.equal(e.serial(), 'hello\n');
  assert.equal(e.port.level('GPIO5'), null, 'level alone is not an output until pinMode says so');
  e.hostlink.feed(e.line('P', 5, 3));
  assert.equal(e.port.level('GPIO5'), 1);
});

test('hostlink maps pinMode pull bits and answers digitalRead from the world', () => {
  const e = espBench();
  e.hostlink.feed(e.line('P', 4, 5));
  assert.equal(e.port.level('GPIO4'), 1, 'INPUT_PULLUP');
  e.port.drive('GPIO4', 0);
  e.hostlink.feed(e.line('G', 4));
  assert.equal(e.written.at(-1), '\x1e00\n');
});

test('hostlink runs a repeated-start I2C exchange and reports NACK for an absent device', () => {
  const e = espBench();
  e.hostlink.feed(e.line('I', 0, 8, 9));
  const bus = e.port.i2cBus('GPIO8', 'GPIO9'); const log = [];
  bus.attach(0x68, { begin: (w) => log.push(`begin${w ? 'W' : 'R'}`), write: (x) => { log.push(x); return true; }, read: () => 0x71, end: () => log.push('end') });
  e.hostlink.feed(`\x1ex${Buffer.from([0, 0x68, 0, 1, 0, 0x75]).toString('hex')}\n`);
  assert.equal(e.written.at(-1), '\x1e0071\n');
  assert.deepEqual(log, ['beginW', 0x75, 'beginR', 'end']);
  e.hostlink.feed(`\x1ew${Buffer.from([0, 0x21, 0, 0, 0, 1]).toString('hex')}\n`);
  assert.equal(e.written.at(-1), '\x1e01\n');
});

test('hostlink expands RMT symbols into a timed waveform that ws2812 can decode', async () => {
  const e = espBench();
  const circuit = await loadCircuit({ devices: [{ id: 's', type: 'ws2812', pins: { din: 'GPIO3' }, count: 1 }] });
  const w = createWorld({ circuit, port: e.port });
  const sym = (bit) => { const v = Buffer.alloc(4); v.writeUInt32LE(bit ? (8 | (1 << 15) | (4 << 16)) >>> 0 : (4 | (1 << 15) | (8 << 16)) >>> 0); return v; };
  const bytes = [0x11, 0x22, 0x33].flatMap((b) => Array.from({ length: 8 }, (_, i) => sym((b >> (7 - i)) & 1)));
  const payload = Buffer.concat([Buffer.from([3]), (() => { const f = Buffer.alloc(4); f.writeUInt32LE(10_000_000); return f; })(), Buffer.from([1]), ...bytes]);
  e.hostlink.feed(`\x1eR${payload.toString('hex')}\n`);
  e.setNow(1000); e.port.fireDue();
  assert.deepEqual(w.report().s.state.pixels, [[0x22, 0x11, 0x33]]);
});

test('hostlink PWM train produces exact edges and catches up when the host wakes late', async () => {
  const e = espBench();
  const circuit = await loadCircuit({ devices: [{ id: 'l', type: 'led', pins: { pin: 'GPIO6' } }] });
  const w = createWorld({ circuit, port: e.port });
  const payload = Buffer.alloc(10); payload[0] = 6; payload.writeUInt32LE(1000, 1); payload.writeUInt32LE(64, 5); payload[9] = 8;
  e.hostlink.feed(`\x1eW${payload.toString('hex')}\n`);
  e.setNow(10_000); e.port.fireDue();
  const s = w.report().l.state;
  assert.equal(s.frequencyHz, 1000); assert.equal(s.dutyPct, 25);
  e.hostlink.feed(`\x1eW${(() => { const p = Buffer.from(payload); p.writeUInt32LE(0, 5); return p; })().toString('hex')}\n`);
  assert.equal(e.port.level('GPIO6'), 0);
  const { transitions } = w.report().l.state;
  e.setNow(30_000); e.port.fireDue();
  assert.equal(w.report().l.state.transitions, transitions, 'zero duty stops the train');
});

/* ---------------- BLE 控制器 ---------------- */
const META_ON = Buffer.from([1, 0x01, 0x0c, 8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x3f]);   // Set Event Mask：含位 61（LE Meta）
test('BLE controller: sync commands complete, async commands report status then result, unknown ones say so', () => {
  const c = new BleController(); const link = c.attachPeer({});
  c.fromHost(Buffer.from([1, 0x03, 0x0c, 0]));
  assert.deepEqual([...c.nextEvent()], [4, 0x0e, 4, 1, 0x03, 0x0c, 0]);
  c.fromHost(META_ON); c.nextEvent();
  c.fromHost(Buffer.from([1, 0x16, 0x20, 2, 0x40, 0]));
  assert.deepEqual([...c.nextEvent()], [4, 0x0f, 4, 0x02, 1, 0x16, 0x20], 'no connection 0x0040 yet: Unknown Connection Identifier in the Command Status, no result event');
  assert.equal(link.connect([1, 2, 3, 4, 5, 6]), 0x40); c.nextEvent();
  c.fromHost(Buffer.from([1, 0x16, 0x20, 2, 0x40, 0]));
  assert.equal(c.nextEvent()[1], 0x0f);
  const done = c.nextEvent();
  assert.deepEqual([done[1], done[3]], [0x3e, 0x04]);
  c.fromHost(Buffer.from([1, 0xee, 0xfd, 0]));
  assert.equal(c.nextEvent()[6], 1, 'Unknown HCI Command, never a fake success');
  assert.equal(c.nextEvent().length, 0);
});

test('BLE controller: ACL from the host reaches the peer that owns the connection handle and is credited with completed packets', () => {
  const c = new BleController(); const got = []; const other = [];
  c.attachPeer({ onAcl: (p) => other.push(p) });
  c.attachPeer({ onCommand: () => {}, onAcl: (p) => got.push(p) }).connect([1, 2, 3, 4, 5, 6]); c.nextEvent();
  c.fromHost(Buffer.from([2, 0x40, 0x20, 5, 0, 1, 0, 4, 0, 0x0b]));
  assert.deepEqual(other, []);
  assert.deepEqual([...got[0]], [1, 0, 4, 0, 0x0b]);
  assert.equal(c.nextEvent()[1], 0x13);
});

test('virtual phone discovers services and reads a characteristic over real ATT PDUs', async () => {
  const e = espBench();
  const circuit = await loadCircuit({ devices: [{ id: 'p', type: 'ble-central' }] });
  const w = createWorld({ circuit, port: e.port }); const c = e.port.ble;
  const adv = Buffer.concat([Buffer.from([1, 0x08, 0x20, 32, 6]), Buffer.from([5, 9]), Buffer.from('demo'), Buffer.alloc(25)]);
  c.fromHost(adv); c.nextEvent();
  c.fromHost(Buffer.from([1, 0x0a, 0x20, 1, 1])); c.nextEvent();
  assert.equal(w.report().p.state.advertising.name, 'demo');
  /* 服务器一侧：按请求回一个主服务、一个特性和它的值 */
  const server = (pdu) => {
    if (pdu[0] === 0x02) return [0x03, 247, 0];
    if (pdu[0] === 0x10) return pdu.readUInt16LE(1) === 1 ? [0x11, 6, 1, 0, 3, 0, 0x34, 0x12] : [0x01, 0x10, 4, 0, 0x0a];
    if (pdu[0] === 0x08) return pdu.readUInt16LE(1) === 1 ? [0x09, 7, 2, 0, 0x02, 3, 0, 0x78, 0x56] : [0x01, 0x08, 4, 0, 0x0a];
    if (pdu[0] === 0x0a) return [0x0b, ...Buffer.from('hi')];
    return [0x01, pdu[0], 0, 0, 0x06];
  };
  const pump = async () => {
    for (let i = 0; i < 40; i++) {
      await new Promise(setImmediate);
      const packet = c.nextEvent();
      if (packet[0] !== 2) continue;
      const pdu = packet.subarray(9); const reply = Buffer.from(server(pdu));
      const l2cap = Buffer.concat([Buffer.from([reply.length, 0, 4, 0]), reply]);
      c.fromHost(Buffer.concat([Buffer.from([2, 0x40, 0x20, l2cap.length, 0]), l2cap])); c.nextEvent();
    }
  };
  w.send({ device: 'p', action: 'connect' }); w.pump();
  w.send({ device: 'p', action: 'read', uuid: '5678' }); w.pump();
  await pump();
  const s = w.report().p.state;
  assert.equal(s.connected, true); assert.equal(s.mtu, 247);
  assert.equal(s.services[0].uuid, '1234');
  assert.equal(Buffer.from(s.services[0].characteristics[0].value, 'base64').toString(), 'hi');
});

/* ---------------- 虚拟局域网 ---------------- */
const STATION_MAC = Buffer.from([0x24, 0x0a, 0xc4, 0, 0, 1]);
const GATEWAY_IP = ipBytes('192.168.4.1'); const STATION_IP = ipBytes('192.168.4.2');

async function lan(extra = {}) {
  const b = bench(); const out = [];
  b.port.wifiLink = (config, onFrame) => { b.deliver = onFrame; b.wifiConfig = config; return (f) => out.push(Buffer.from(f)); };
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap', ...extra }] }), port: b.port });
  return { ...b, w, out };
}

const fromStation = (proto, payload, dst = GATEWAY_IP) => ipv4Frame({ dstMac: Buffer.alloc(6, 2), srcMac: STATION_MAC, src: STATION_IP, dst, proto, payload });

function arpFrame(sender, target) {
  const f = Buffer.alloc(42);
  f.fill(0xff, 0, 6); STATION_MAC.copy(f, 6); f.writeUInt16BE(0x0806, 12);
  f.writeUInt16BE(1, 14); f.writeUInt16BE(0x0800, 16); f[18] = 6; f[19] = 4; f.writeUInt16BE(1, 20);
  STATION_MAC.copy(f, 22); sender.copy(f, 28); target.copy(f, 38);
  return f;
}

test('virtual LAN answers ARP for the gateway but not DHCP address probes', async () => {
  const n = await lan();
  n.deliver(arpFrame(Buffer.alloc(4), STATION_IP));
  assert.equal(n.out.length, 0, 'answering a probe would make DHCP decline its own address');
  n.deliver(arpFrame(STATION_IP, GATEWAY_IP));
  const reply = parseFrame(n.out[0]);
  assert.equal(reply.arp.op, 2);
  assert.deepEqual([...reply.arp.senderIp], [...GATEWAY_IP]);
});

test('virtual LAN resolves only declared names and echoes only declared UDP ports', async () => {
  const n = await lan({ dns: { 'a.lan': '10.0.0.9' }, udpEcho: [7] });
  const query = (name) => {
    const labels = name.split('.').flatMap((l) => [l.length, ...Buffer.from(l)]);
    return Buffer.from([0xab, 0xcd, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, 1, 0, 1]);
  };
  const dnsTo = (data) => fromStation(PROTO.UDP, udpPayload({ src: STATION_IP, dst: GATEWAY_IP, srcPort: 3333, dstPort: 53, data }));
  n.deliver(dnsTo(query('a.lan')));
  const ok = parseFrame(n.out.at(-1)).ip.payload;
  assert.equal(ok[8 + 3] & 0x0f, 0); assert.deepEqual([...ok.subarray(-4)], [10, 0, 0, 9]);
  n.deliver(dnsTo(query('b.lan')));
  assert.equal(parseFrame(n.out.at(-1)).ip.payload[8 + 3] & 0x0f, 3, 'NXDOMAIN');
  const before = n.out.length;
  n.deliver(fromStation(PROTO.UDP, udpPayload({ src: STATION_IP, dst: GATEWAY_IP, srcPort: 1, dstPort: 9, data: Buffer.from('x') })));
  assert.equal(n.out.length, before, 'undeclared port gets no echo');
  n.deliver(fromStation(PROTO.UDP, udpPayload({ src: STATION_IP, dst: GATEWAY_IP, srcPort: 1, dstPort: 7, data: Buffer.from('x') })));
  assert.equal(n.out.length, before + 1);
  assert.equal(n.w.report().n.state.station.ip, '192.168.4.2');
});

test('virtual LAN serves declared HTTP paths over a checksummed TCP flow and 404s the rest', async () => {
  const n = await lan({ http: { '/ok': 'body' } });
  const seg = (o) => fromStation(PROTO.TCP, tcpPayload({ src: STATION_IP, dst: GATEWAY_IP, srcPort: 5000, dstPort: 80, ...o }));
  n.deliver(seg({ seq: 100, ack: 0, flags: TCP_FLAG.SYN }));
  const synAck = parseTcp(parseFrame(n.out.at(-1)).ip.payload);
  assert.equal(synAck.flags, TCP_FLAG.SYN | TCP_FLAG.ACK); assert.equal(synAck.ack, 101);
  const req = Buffer.from('GET /ok HTTP/1.1\r\n\r\n');
  n.deliver(seg({ seq: 101, ack: synAck.seq + 1, flags: TCP_FLAG.ACK | TCP_FLAG.PSH, data: req }));
  const text = n.out.map((f) => parseTcp(parseFrame(f).ip.payload).data.toString()).join('');
  assert.match(text, /200 OK[\s\S]*body$/);
  assert.deepEqual(n.w.report().n.state.http[0], { host: '192.168.4.1', method: 'GET', path: '/ok', status: 200 });
  n.deliver(seg({ seq: 101, ack: synAck.seq + 1, flags: TCP_FLAG.ACK | TCP_FLAG.PSH, data: req }));
  assert.equal(n.w.report().n.state.http.length, 1, 'a retransmitted request is not served twice');
});

test('virtual LAN refuses TCP when no HTTP routes are declared', async () => {
  const n = await lan();
  n.deliver(fromStation(PROTO.TCP, tcpPayload({ src: STATION_IP, dst: GATEWAY_IP, srcPort: 5000, dstPort: 80, seq: 1, ack: 0, flags: TCP_FLAG.SYN })));
  assert.ok(parseTcp(parseFrame(n.out.at(-1)).ip.payload).flags & TCP_FLAG.RST);
});

/* ---------------- 虚拟局域网：时间服务器、TLS 与连接事实 ---------------- */
const dnsQuery = (name) => {
  const labels = name.split('.').flatMap((l) => [l.length, ...Buffer.from(l)]);
  return Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, 1, 0, 1]);
};
const udpTo = (dst, dstPort, data) => fromStation(PROTO.UDP, udpPayload({ src: STATION_IP, dst, srcPort: 4321, dstPort, data }), dst);
const lastUdp = (n) => parseUdp(parseFrame(n.out.at(-1)).ip.payload);
const resolve = (n, name) => {
  n.deliver(udpTo(GATEWAY_IP, 53, dnsQuery(name)));
  const reply = lastUdp(n).data;
  return (reply[3] & 0x0f) === 3 ? null : [...reply.subarray(-4)].join('.');
};
/* RFC 5905 客户端请求：LI 0、VN 4、mode 3，transmit 时间戳是客户端自己的标记 */
const ntpRequest = (mode = 3) => { const q = Buffer.alloc(48); q[0] = (4 << 3) | mode; q[2] = 6; Buffer.from('01234567').copy(q, 40); return q; };

test('NTP timestamps count seconds from 1900 with a 2^-32 fraction, exactly', () => {
  assert.deepEqual([...ntpTimestamp(0)], [0x83, 0xaa, 0x7e, 0x80, 0, 0, 0, 0]);
  assert.equal(ntpTimestamp(1.5e6).readUInt32BE(4), 0x80000000);
  assert.equal(ntpTimestamp(Date.parse('2026-01-01T00:00:00Z') * 1000).readUInt32BE(0), Date.parse('2026-01-01T00:00:00Z') / 1000 + 2208988800);
});

test('virtual LAN answers NTP client requests in server mode at the scenario time plus the simulated clock', async () => {
  const n = await lan({ ntp: { time: '2026-05-01T12:00:00Z' } });
  n.setNow(1_500_000);
  const server = ipBytes(resolve(n, '0.pool.ntp.org'));
  assert.deepEqual([...server], [203, 0, 113, 123]);
  n.deliver(udpTo(server, 123, ntpRequest()));
  const reply = lastUdp(n);
  assert.deepEqual([reply.srcPort, reply.dstPort, reply.data.length], [123, 4321, 48]);
  const r = reply.data;
  assert.deepEqual([r[0] >> 6, (r[0] >> 3) & 7, r[0] & 7, r[1], r[2]], [0, 4, 4, 1, 6], 'LI 0, version echoed, server mode, stratum 1, poll echoed');
  assert.equal(r.toString('latin1', 12, 15), 'SIM');
  assert.deepEqual(r.subarray(24, 32), ntpRequest().subarray(40, 48), 'origin = the client transmit timestamp');
  const expected = ntpTimestamp((Date.parse('2026-05-01T12:00:00Z') + 1500) * 1000);
  for (const at of [16, 32, 40]) assert.deepEqual(r.subarray(at, at + 8), expected);
  n.deliver(udpTo(server, 123, ntpRequest()));
  assert.deepEqual(lastUdp(n).data, r, 'same request at the same simulated instant, same bytes');
  /* 直连地址的 NTP 也答（AP 后面只有一台虚拟主机，时间是全网同一个） */
  n.deliver(udpTo(ipBytes('129.6.15.28'), 123, ntpRequest()));
  assert.equal(lastUdp(n).data.length, 48);
  const before = n.out.length;
  n.deliver(udpTo(server, 123, ntpRequest(1)));
  assert.equal(n.out.length, before, 'symmetric-active mode is not a client request');
  const log = n.w.report().n.state.ntpRequests;
  assert.deepEqual(log.map((e) => [e.to, e.name ?? null, e.answered]), [
    ['203.0.113.123:123', '0.pool.ntp.org', true], ['203.0.113.123:123', '0.pool.ntp.org', true], ['129.6.15.28:123', null, true], ['203.0.113.123:123', '0.pool.ntp.org', false],
  ]);
  assert.equal(log[0].time, '2026-05-01T12:00:01.500Z');
  assert.deepEqual(n.w.report().n.state.udp, [], 'NTP traffic is not generic UDP');
});

test('time-server names resolve by default, declared DNS wins, other names stay NXDOMAIN', async () => {
  const n = await lan({ dns: { 'pool.ntp.org': '10.0.0.7', '*.lan': '10.0.0.8' } });
  assert.equal(resolve(n, 'pool.ntp.org'), '10.0.0.7');
  assert.equal(resolve(n, 'ntp.aliyun.com'), '203.0.113.123');
  assert.equal(resolve(n, 'TIME.NIST.GOV'), '203.0.113.123');
  assert.equal(resolve(n, 'cn.pool.ntp.org'), '203.0.113.123');
  assert.equal(resolve(n, 'a.b.lan'), '10.0.0.8');
  assert.equal(resolve(n, 'lan'), null, 'a wildcard needs at least one label in front');
  assert.equal(resolve(n, 'api.openweathermap.org'), null);
  const custom = await lan({ ntp: { address: '192.168.4.1', hosts: ['clock.lab'] } });
  assert.equal(resolve(custom, 'clock.lab'), '192.168.4.1');
  assert.equal(resolve(custom, 'pool.ntp.org'), null, 'hosts replaces the default list');
});

test('ntp: false takes the time server off the network', async () => {
  const n = await lan({ ntp: false });
  assert.equal(resolve(n, 'pool.ntp.org'), null);
  const before = n.out.length;
  n.deliver(udpTo(ipBytes('203.0.113.123'), 123, ntpRequest()));
  assert.equal(n.out.length, before);
  assert.deepEqual(n.w.report().n.state.udp.map((u) => u.to), ['203.0.113.123:123']);
  assert.equal(n.w.report().n.state.ntp, null);
});

test('wifi-ap rejects malformed ntp settings before the firmware starts', async () => {
  for (const ntp of [{ time: 'yesterday' }, { address: '1.2.3' }, { hosts: 'pool.ntp.org' }, { zone: 8 }, 'on', null]) {
    await assert.rejects(loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap', ntp }] }), (e) => e.code === 'SIM_CIRCUIT_INVALID', JSON.stringify(ntp));
  }
  const c = await loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap', ntp: { time: 0 } }] });
  assert.equal(c.devices[0].params.ntp.time, '1970-01-01T00:00:00.000Z');
});

/* 最小 TLS 1.2 ClientHello：记录头、握手头、版本、random、空 session id、一个套件、空压缩、server_name 扩展 */
function u16(v) { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; }
function clientHello(sni) {
  const name = Buffer.from(sni);
  const sniExt = Buffer.concat([Buffer.from([0, 0]), u16(name.length + 5), u16(name.length + 3), Buffer.from([0]), u16(name.length), name]);
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32, 7), Buffer.from([0]), u16(2), Buffer.from([0xc0, 0x2f]), Buffer.from([1, 0]), u16(sniExt.length), sniExt]);
  const hs = Buffer.concat([Buffer.from([1, 0]), u16(body.length), body]);
  return Buffer.concat([Buffer.from([0x16, 3, 1]), u16(hs.length), hs]);
}

test('TLS ClientHello parsing finds SNI and waits for the whole record', () => {
  const hello = clientHello('api.example.com');
  assert.deepEqual(tlsClientHello(hello), { complete: true, sni: 'api.example.com' });
  assert.deepEqual(tlsClientHello(hello.subarray(0, 20)), { complete: false });
  assert.equal(tlsClientHello(Buffer.from('GET / HTTP/1.1\r\n\r\n')), null);
});

test('virtual LAN reports a TLS connection with its SNI and resets it instead of faking a handshake', async () => {
  const n = await lan({ dns: { 'api.example.com': '10.0.0.5' }, http: { '/': 'x' } });
  assert.equal(resolve(n, 'api.example.com'), '10.0.0.5');
  const dst = ipBytes('10.0.0.5');
  const seg = (o) => fromStation(PROTO.TCP, tcpPayload({ src: STATION_IP, dst, srcPort: 5001, dstPort: 443, ...o }), dst);
  n.deliver(seg({ seq: 10, ack: 0, flags: TCP_FLAG.SYN }));
  const synAck = parseTcp(parseFrame(n.out.at(-1)).ip.payload);
  const hello = clientHello('api.example.com');
  n.deliver(seg({ seq: 11, ack: synAck.seq + 1, flags: TCP_FLAG.ACK | TCP_FLAG.PSH, data: hello.subarray(0, 30) }));
  assert.equal(parseTcp(parseFrame(n.out.at(-1)).ip.payload).flags, TCP_FLAG.ACK, 'half a ClientHello is only acknowledged');
  n.deliver(seg({ seq: 41, ack: synAck.seq + 1, flags: TCP_FLAG.ACK | TCP_FLAG.PSH, data: hello.subarray(30) }));
  const last = parseTcp(parseFrame(n.out.at(-1)).ip.payload);
  assert.ok(last.flags & TCP_FLAG.RST); assert.equal(last.data.length, 0, 'no TLS bytes are sent back');
  const s = n.w.report().n.state;
  assert.deepEqual(s.tls, [{ to: '10.0.0.5:443', name: 'api.example.com', sni: 'api.example.com', answered: false }]);
  assert.deepEqual(s.connections, [{ to: '10.0.0.5:443', name: 'api.example.com', outcome: 'tls-refused' }]);
  assert.deepEqual(s.http, []);
});

test('refused TCP connections are still reported with their target', async () => {
  const n = await lan({ dns: { 'api.example.com': '10.0.0.5' } });
  resolve(n, 'api.example.com');
  const dst = ipBytes('10.0.0.5');
  n.deliver(fromStation(PROTO.TCP, tcpPayload({ src: STATION_IP, dst, srcPort: 5002, dstPort: 443, seq: 1, ack: 0, flags: TCP_FLAG.SYN }), dst));
  assert.deepEqual(n.w.report().n.state.connections, [{ to: '10.0.0.5:443', name: 'api.example.com', outcome: 'refused' }]);
});

/* ---------------- 虚拟局域网：仿真里没有模型的对端 ---------------- */
/* MQTT CONNECT：固定头 0x10 + 剩余长度，可变头 = 协议名、级别、连接标志（clean session）、保活 60 s，载荷 = 客户端 ID */
function mqttConnectPacket({ name = 'MQTT', level = 4, clientId = 'esp-sensor-01' } = {}) {
  const lenStr16 = (s) => Buffer.concat([u16(Buffer.byteLength(s)), Buffer.from(s, 'latin1')]);
  const rest = Buffer.concat([lenStr16(name), Buffer.from([level, 0x02]), u16(60), ...(level === 5 ? [Buffer.from([0])] : []), lenStr16(clientId)]);
  return Buffer.concat([Buffer.from([0x10, rest.length]), rest]);
}

test('MQTT CONNECT is recognised from its fixed header, protocol name and level, and nothing else is guessed', () => {
  const v311 = mqttConnectPacket();
  assert.equal(mqttConnect(v311), true);
  assert.equal(mqttConnect(mqttConnectPacket({ level: 5 })), true);
  assert.equal(mqttConnect(mqttConnectPacket({ name: 'MQIsdp', level: 3 })), true, 'MQTT 3.1');
  assert.equal(mqttConnect(mqttConnectPacket({ level: 3 })), false, '"MQTT" names levels 4 and 5 only');
  assert.equal(mqttConnect(Buffer.from([0x12, ...v311.subarray(1)])), false, 'CONNECT flags must be zero');
  assert.equal(mqttConnect(v311.subarray(0, 8)), false, 'the protocol level has not arrived');
  /* 剩余长度用两个字节（>127）时协议名在第 4 字节开始 */
  const long = mqttConnectPacket({ clientId: 'x'.repeat(200) });
  const twoByteLength = Buffer.concat([Buffer.from([0x10, (long.length - 2) % 128 | 0x80, Math.floor((long.length - 2) / 128)]), long.subarray(2)]);
  assert.equal(mqttConnect(twoByteLength), true);
  assert.equal(clientProtocol(v311), 'mqtt');
  assert.equal(clientProtocol(Buffer.from([0x00, 0x01, 0x02])), null);
  assert.equal(clientProtocol(Buffer.from('GET / HTTP/1.1\r\n')), null);
});

test('HTTP request lines and TLS records are recognised from their first bytes, even split across segments', () => {
  assert.equal(httpRequestStart(Buffer.from('GET /a HTTP/1.1')), true);
  assert.equal(httpRequestStart(Buffer.from('PO')), true, 'a method still arriving');
  assert.equal(httpRequestStart(Buffer.from(' GET')), false);
  assert.equal(httpRequestStart(mqttConnectPacket()), false);
  assert.equal(httpRequestStart(Buffer.from('PING\r\n')), false);
  const hello = clientHello('a.lan');
  for (const n of [1, 2, 5]) assert.deepEqual(tlsClientHello(hello.subarray(0, n)), { complete: false }, `${n} bytes of a ClientHello`);
  assert.equal(tlsClientHello(Buffer.from([0x16, 0x02])), null);
});

/* 固件连 IP:1883 的 MQTT broker（PubSubClient 的形状：直连地址，建连后先发 CONNECT） */
const MQTT_BROKER = '10.0.0.7';
const toBroker = (o) => fromStation(PROTO.TCP, tcpPayload({ src: STATION_IP, dst: ipBytes(MQTT_BROKER), srcPort: 50001, dstPort: 1883, ...o }), ipBytes(MQTT_BROKER));
const lastTcp = (n) => parseTcp(parseFrame(n.out.at(-1)).ip.payload);

test('an MQTT CONNECT to a host that only speaks HTTP is reported as unanswered with its port and protocol, and reset', async () => {
  const n = await lan({ http: { '/': 'x' } });
  n.deliver(toBroker({ seq: 7, ack: 0, flags: TCP_FLAG.SYN }));
  const synAck = lastTcp(n);
  const connect = mqttConnectPacket();
  n.deliver(toBroker({ seq: 8, ack: synAck.seq + 1, flags: TCP_FLAG.ACK | TCP_FLAG.PSH, data: connect }));
  const last = lastTcp(n);
  assert.ok(last.flags & TCP_FLAG.RST, 'the firmware sees the connection fail instead of waiting for a CONNACK that never comes');
  assert.equal(last.data.length, 0);
  const s = n.w.report().n.state;
  assert.deepEqual(s.connections, [{ to: '10.0.0.7:1883', outcome: 'unanswered', protocol: 'mqtt', bytes: connect.length, head: connect.subarray(0, 32).toString('base64') }]);
  assert.deepEqual(s.http, []);
});

test('first bytes the virtual host cannot place are unanswered with no protocol named', async () => {
  const n = await lan({ http: { '/': 'x' } });
  n.deliver(toBroker({ seq: 7, ack: 0, flags: TCP_FLAG.SYN }));
  const data = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  n.deliver(toBroker({ seq: 8, ack: lastTcp(n).seq + 1, flags: TCP_FLAG.ACK | TCP_FLAG.PSH, data }));
  assert.ok(lastTcp(n).flags & TCP_FLAG.RST);
  assert.deepEqual(n.w.report().n.state.connections, [{ to: '10.0.0.7:1883', outcome: 'unanswered', protocol: null, bytes: 4, head: data.toString('base64') }]);
});

test('an HTTP request asking to upgrade to WebSocket is unanswered with protocol websocket and reset, not served a declared page', async () => {
  const n = await lan({ http: { '/': 'x' } });
  const seg = (o) => fromStation(PROTO.TCP, tcpPayload({ src: STATION_IP, dst: ipBytes(MQTT_BROKER), srcPort: 50002, dstPort: 80, ...o }), ipBytes(MQTT_BROKER));
  n.deliver(seg({ seq: 7, ack: 0, flags: TCP_FLAG.SYN }));
  const head = Buffer.from('GET / HTTP/1.1\r\nHost: ws.lan\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  n.deliver(seg({ seq: 8, ack: lastTcp(n).seq + 1, flags: TCP_FLAG.ACK | TCP_FLAG.PSH, data: head }));
  const last = lastTcp(n);
  assert.ok(last.flags & TCP_FLAG.RST);
  assert.equal(last.data.length, 0, 'no HTTP 200 page passed off as the WebSocket server');
  const s = n.w.report().n.state;
  assert.deepEqual(s.connections, [{ to: '10.0.0.7:80', outcome: 'unanswered', protocol: 'websocket', bytes: head.length, head: head.subarray(0, 32).toString('base64') }]);
  assert.deepEqual(s.http, []);
});

test('without declared HTTP an MQTT connection is refused at SYN with its target and port', async () => {
  const n = await lan();
  n.deliver(toBroker({ seq: 7, ack: 0, flags: TCP_FLAG.SYN }));
  assert.ok(lastTcp(n).flags & TCP_FLAG.RST);
  assert.deepEqual(n.w.report().n.state.connections, [{ to: '10.0.0.7:1883', outcome: 'refused' }]);
});

test('an HTTP request whose method is split across segments is still served', async () => {
  const n = await lan({ http: { '/ok': 'body' } });
  const seg = (o) => fromStation(PROTO.TCP, tcpPayload({ src: STATION_IP, dst: GATEWAY_IP, srcPort: 5003, dstPort: 8080, ...o }));
  n.deliver(seg({ seq: 100, ack: 0, flags: TCP_FLAG.SYN }));
  const ack = lastTcp(n).seq + 1;
  n.deliver(seg({ seq: 101, ack, flags: TCP_FLAG.ACK | TCP_FLAG.PSH, data: Buffer.from('GE') }));
  n.deliver(seg({ seq: 103, ack, flags: TCP_FLAG.ACK | TCP_FLAG.PSH, data: Buffer.from('T /ok HTTP/1.1\r\n\r\n') }));
  const s = n.w.report().n.state;
  assert.deepEqual(s.http, [{ host: '192.168.4.1', method: 'GET', path: '/ok', status: 200 }]);
  assert.deepEqual(s.connections, [{ to: '192.168.4.1:8080', outcome: 'http' }]);
});

test('UDP records say whether anyone answered', async () => {
  const n = await lan({ udpEcho: [7] });
  n.deliver(udpTo(ipBytes(MQTT_BROKER), 1884, Buffer.from('sn')));
  n.deliver(udpTo(ipBytes(MQTT_BROKER), 7, Buffer.from('echo')));
  assert.deepEqual(n.w.report().n.state.udp, [
    { to: '10.0.0.7:1884', bytes: 2, data: Buffer.from('sn').toString('base64'), answered: false },
    { to: '10.0.0.7:7', bytes: 4, data: Buffer.from('echo').toString('base64'), answered: true },
  ]);
});

/* ---------------- 射频事实（替身的 V 帧） ---------------- */
const radioFrame = (kind, ...fields) => Buffer.concat([Buffer.from([kind]), ...fields.map((f) => (Buffer.isBuffer(f) ? f : Buffer.from(f)))]);
const lenStr = (s) => Buffer.concat([Buffer.from([Buffer.byteLength(s)]), Buffer.from(s)]);
const le16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };

test('hostlink turns the shim radio frames into credentials and merged connection outcomes', () => {
  const e = espBench();
  const feed = (buf) => e.hostlink.feed(`\x1eV${buf.toString('hex')}\n`);
  e.setNow(1000);
  feed(radioFrame(0, [0, 3], lenStr('YOUR_SSID'), lenStr('YOUR_PASSWORD'), [0]));
  feed(radioFrame(0, [0, 3], lenStr('YOUR_SSID'), lenStr('YOUR_PASSWORD'), [0]));
  feed(radioFrame(1));
  for (const t of [2000, 3000, 4000]) { e.setNow(t); feed(radioFrame(3, le16(201), [0xa6], lenStr('YOUR_SSID'))); }
  feed(radioFrame(0, [0, 0], lenStr('lab'), lenStr(''), [0]));
  e.setNow(5000);
  feed(radioFrame(2, [6, 3], lenStr('lab')));
  feed(radioFrame(4, [192, 168, 4, 2]));
  const r = e.port.radio.report();
  assert.deepEqual(r.credentials, [
    { interface: 'sta', ssid: 'YOUR_SSID', password: 'YOUR_PASSWORD', auth: 'wpa2-psk', unchanged: false, us: 1000, wifiAp: { ssid: 'YOUR_SSID', password: 'YOUR_PASSWORD', auth: 'wpa2-psk' } },
    { interface: 'sta', ssid: 'lab', password: '', auth: 'open', unchanged: false, us: 4000, wifiAp: { ssid: 'lab', password: '', auth: 'open' } },
  ]);
  assert.deepEqual(r.station, {
    started: true, ip: '192.168.4.2',
    attempts: [
      { ssid: 'YOUR_SSID', ok: false, reasonCode: 201, reason: 'NO_AP_FOUND', count: 3, firstUs: 2000, lastUs: 4000 },
      { ssid: 'lab', ok: true, channel: 6, auth: 'wpa2-psk', count: 1, firstUs: 5000, lastUs: 5000 },
    ],
  });
  assert.deepEqual(r.softAp, { started: false, active: false, ssid: null, stations: [] });
  assert.equal(e.serial(), '', 'radio frames never reach the user serial');
});

test('radio result matches firmware credentials against the virtual APs and says when runtime facts are missing', () => {
  const e = espBench();
  e.hostlink.feed(`\x1eV${radioFrame(0, [0, 3], lenStr('YOUR_SSID'), lenStr('YOUR_PASSWORD'), [0]).toString('hex')}\n`);
  const circuit = { devices: [{ id: 'net', type: 'wifi-ap', params: { ssid: 'iterb', password: 'iterb-password', auth: 'wpa2-psk' } }, { id: 'same', type: 'wifi-ap', params: { ssid: 'YOUR_SSID', password: 'YOUR_PASSWORD', auth: 'wpa2-wpa3' } }] };
  const linked = { uses: [{ use: 'wifi', symbols: ['esp_wifi_init'] }], wifiObserved: true };
  const { radio } = radioResult(linked, { port: e.port }, circuit);
  assert.deepEqual(radio.linked, linked.uses);
  assert.deepEqual(radio.wifi.credentials[0].matches, ['same']);
  assert.deepEqual(radio.wifi.virtualAps.map((a) => [a.device, a.ssid]), [['net', 'iterb'], ['same', 'YOUR_SSID']]);
  assert.deepEqual(radioResult(linked, null, null).radio.wifi.observable, false);
  const bare = radioResult({ ...linked, wifiObserved: false }, { port: e.port }, circuit).radio.wifi;
  assert.equal(bare.observable, false, 'Wi-Fi linked without the Arduino WiFi library is not observed');
  assert.match(bare.reason, /without the Arduino WiFi library/);
  assert.deepEqual(radioResult(null, null, null), {}, 'chips without a radio table report nothing');
});

/* ---------------- 已配网设备：Wi-Fi 凭据预置进 NVS ---------------- */
test('NVS CRC32 follows zlib with the IDF seed', () => {
  assert.equal(nvsCrc32(Buffer.from('123456789'), 0), 0xcbf43926, 'standard CRC-32 check value');
  assert.equal(nvsCrc32(Buffer.alloc(0)), 0xffffffff);
});

/* 读回：按 IDF 文档的格式解析第 0 页，校验页头、条目 CRC 与 blob 数据 CRC */
function readNvsPage(part) {
  assert.equal(part.readUInt32LE(0), 0xfffffffe, 'page ACTIVE');
  assert.equal(part[8], 0xfe, 'format version 2');
  assert.equal(part.readUInt32LE(28), nvsCrc32(part.subarray(4, 28)));
  const out = {}; const names = {};
  for (let i = 0; i < 126;) {
    const state = (part[32 + (i >> 2)] >> ((i & 3) * 2)) & 3;
    if (state === 3) break;
    assert.equal(state, 2, 'written');
    const e = part.subarray(64 + i * 32, 96 + i * 32);
    assert.equal(e.readUInt32LE(4), nvsCrc32(Buffer.concat([e.subarray(0, 4), e.subarray(8, 32)])), `entry ${i} crc`);
    const key = e.toString('utf8', 8, 8 + e.subarray(8, 24).indexOf(0));
    if (e[0] === 0) names[e[24]] = key;
    else if (e[1] === 0x42) {
      const size = e.readUInt16LE(24); const data = part.subarray(96 + i * 32, 96 + i * 32 + size);
      assert.equal(e.readUInt32LE(28), nvsCrc32(data), `${key} data crc`);
      out[`${names[e[0]]}/${key}`] = data;
    } else if (e[1] === 0x48) out[`${names[e[0]]}/${key}#index`] = [e.readUInt32LE(24), e[28], e[29]];
    else out[`${names[e[0]]}/${key}`] = e[24];
    i += e[2];
  }
  return out;
}

test('a provisioned wifi-ap seeds the station credentials in the shape the IDF Wi-Fi driver stores them', async () => {
  const circuit = await loadCircuit({ devices: [{ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass' }] });
  const seed = provisionedStation(circuit);
  assert.deepEqual(seed, { device: 'net', ssid: 'lab-net', password: 'secret-pass', auth: 'wpa2-psk' });
  const table = Buffer.alloc(64, 0xff);
  const row = (at, type, subtype, offset, size, label) => { table.writeUInt16LE(0x50aa, at); table[at + 2] = type; table[at + 3] = subtype; table.writeUInt32LE(offset, at + 4); table.writeUInt32LE(size, at + 8); table.fill(0, at + 12, at + 28); table.write(label, at + 12); };
  row(0, 1, 2, 0x9000, 0x5000, 'nvs'); row(32, 0, 0x10, 0x10000, 0x100000, 'app0');
  const nvs = seedNvs({ partitions: table, seed });
  assert.deepEqual([nvs.label, nvs.offset, nvs.image.length], ['nvs', 0x9000, 0x5000]);
  assert.ok(nvs.image.subarray(4096).every((b) => b === 0xff), 'the other pages stay erased for the firmware');
  const kv = readNvsPage(nvs.image);
  assert.deepEqual([...kv['nvs.net80211/sta.ssid']], [7, 0, 0, 0, ...Buffer.from('lab-net'), ...new Array(25).fill(0)]);
  assert.equal(kv['nvs.net80211/sta.pswd'].length, 65);
  assert.equal(kv['nvs.net80211/sta.pswd'].toString('utf8', 0, 11), 'secret-pass');
  assert.deepEqual(kv['nvs.net80211/sta.ssid#index'], [36, 1, 0]);
  assert.equal(kv['nvs.net80211/sta.minauth'], 3);
  const open = provisionedStation(await loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap', ssid: 'cafe', auth: 'open' }] }));
  assert.equal(readNvsPage(seedNvs({ partitions: table, seed: open }).image)['nvs.net80211/sta.minauth'], 0);
});

test('provisioning is explicit, single and needs an nvs partition', async () => {
  assert.equal(provisionedStation(await loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap', provisioned: false }] })), null);
  assert.throws(() => provisionedStation({ devices: [{ id: 'a', type: 'wifi-ap', params: { provisioned: true } }, { id: 'b', type: 'wifi-ap', params: { provisioned: true } }] }), (e) => e.code === 'SIM_CIRCUIT_INVALID');
  const table = Buffer.alloc(32, 0xff); table.writeUInt16LE(0x50aa, 0); table[2] = 0; table[3] = 0x10; table.writeUInt32LE(0x10000, 4); table.writeUInt32LE(0x100000, 8); table.fill(0, 12, 28);
  assert.throws(() => seedNvs({ partitions: table, seed: { device: 'n', ssid: 'x', password: 'y', auth: 'wpa2-psk' } }), (e) => e.code === 'SIM_WIFI_PROVISION_UNSUPPORTED');
});

test('credentials handed back unchanged from storage are reported as stored, the rest as firmware', () => {
  const e = espBench();
  const feed = (buf) => e.hostlink.feed(`\x1eV${buf.toString('hex')}\n`);
  feed(radioFrame(0, [0, 3], lenStr('lab-net'), lenStr('secret-pass'), [1]));
  feed(radioFrame(0, [1, 3], lenStr('Setup-AP'), lenStr(''), [0]));
  feed(radioFrame(5));
  feed(radioFrame(0, [1, 0], lenStr(''), lenStr(''), [0]));
  feed(radioFrame(7));
  const stored = { device: 'net', ssid: 'lab-net', password: 'secret-pass', auth: 'wpa2-psk', partition: { label: 'nvs', offset: 0x9000 } };
  const circuit = { devices: [{ id: 'net', type: 'wifi-ap', params: { ssid: 'lab-net', password: 'secret-pass', auth: 'wpa2-psk' } }] };
  const { wifi } = radioResult({ uses: [{ use: 'wifi', symbols: [] }], wifiObserved: true }, { port: e.port }, circuit, stored).radio;
  assert.deepEqual(wifi.credentials.map((c) => [c.interface, c.source ?? null, c.matches ?? null]), [['sta', 'stored', ['net']], ['ap', null, null], ['ap', null, null]]);
  assert.deepEqual(wifi.stored, { seeded: true, device: 'net', ssid: 'lab-net', auth: 'wpa2-psk', partition: { label: 'nvs', offset: 0x9000 } });
  assert.deepEqual(wifi.softAp, { started: true, active: false, ssid: 'Setup-AP', stations: [] }, 'a closed config portal keeps its name; clearing the AP config is not a new name');
  const literal = radioResult({ uses: [], wifiObserved: true }, { port: e.port }, circuit, null).radio.wifi;
  assert.equal(literal.credentials[0].source, 'firmware', 'nothing was seeded');
  assert.deepEqual(literal.stored, { seeded: false });
});

/* ---------------- 步进电机驱动（A4988 / DRV8825，STEP/DIR） ---------------- */
test('stepper driver counts STEP rising edges by DIR, honours EN/SLEEP and the chip microstep table', async () => {
  const b = await world({
    devices: [{ id: 'm', type: 'stepper-driver', chip: 'a4988', pins: { step: 'A', dir: 'B', en: 'C', ms1: 'D', ms2: 'E' } }],
  });
  const step = (n) => { for (let i = 0; i < n; i++) { b.port.driver('A', 1, null); b.advance(500); b.port.driver('A', 0, null); b.advance(500); } };
  b.port.driver('C', 0, null); b.port.driver('A', 0, null);
  assert.deepEqual([b.state('m').microsteps, b.state('m').enabled], [1, true], 'MS pins low (internal pull-downs) = full step');
  b.port.driver('B', 1, null);
  step(3);
  b.port.driver('B', 0, null);
  step(1);
  assert.deepEqual([b.state('m').position, b.state('m').steps, b.state('m').direction], [2, 4, 'reverse']);
  b.port.driver('C', 1, null);
  step(2);
  assert.equal(b.state('m').steps, 4, 'EN high disables the translator: no steps');
  b.port.driver('C', 0, null); b.port.driver('D', 1, null); b.port.driver('E', 1, null);
  assert.equal(b.state('m').microsteps, 8, 'A4988 MS1=H MS2=H MS3=L is 1/8 step');
  b.port.driver('B', 1, null);
  step(8);
  assert.deepEqual([b.state('m').position, b.state('m').fullSteps], [10, 10 / 8]);
  assert.ok(Math.abs(b.state('m').stepRateHz - 1000) < 1, `${b.state('m').stepRateHz} Hz`);
});

test('DRV8825 uses its own mode table (MODE2 alone is 1/16) and an undefined A4988 mode counts no steps', async () => {
  const drv = await world({ devices: [{ id: 'm', type: 'stepper-driver', chip: 'drv8825', pins: { step: 'A', dir: 'B', ms3: 'F' } }] });
  drv.port.driver('F', 1, null);
  assert.equal(drv.state('m').microsteps, 16);
  const a = await world({ devices: [{ id: 'm', type: 'stepper-driver', chip: 'a4988', pins: { step: 'A', dir: 'B', ms3: 'F' } }] });
  a.port.driver('F', 1, null); a.port.driver('A', 0, null);
  a.port.driver('A', 1, null); a.advance(10);
  assert.deepEqual([a.state('m').microsteps, a.state('m').steps, a.state('m').undefinedMode], [null, 0, '001']);
});
