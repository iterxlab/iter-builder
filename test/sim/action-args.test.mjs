/**
 * [INPUT]: 依赖 src/sim/devices 的注册表与目录、src/sim/world 的 loadCircuit/createWorld/McuPort、src/sim/esp/port 的 createEspPort（BLE 设备与 wifi-client 的端口）；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归：动作参数合同——set 以外的每个动作都声明参数校验；缺参数、类型不对、取值越界在调度前（电路加载与运行中注入的 send）以 SIM_CIRCUIT_INVALID 失败，消息点名设备、动作、参数与期望；
 *           合法调用照常生效（i2s-mic samples、analog play、button hold、keypad press/type、rotary-encoder press/rotate、max30102 push、vc0706 frame、paj7620 gesture）；
 *           设备目录公开麦克风、光学采样注入参数的形状；全部设备动作逐参数灌入坏值，要么在 send 时以 SIM_ 错误码拒绝，要么被接受且运行中不抛错。
 * [POS]: test/sim 的动作参数合同证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DEVICE_TYPES, describeDevices } from '../../src/sim/devices/index.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', 'adc', 'i2c', 'spi', 'i2s', 'uart', 'wifi', 'ble'];

/* 手动时钟的假引擎；BLE 设备要 ESP 端口上的虚拟控制器 */
function bench({ esp = false } = {}) {
  let t = 0;
  const step = (port) => (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  if (esp) {
    const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
    const { port } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: () => {}, onConsole: () => {} });
    port.powered = true;
    return { port, advance: step(port) };
  }
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  return { port, advance: step(port) };
}

async function world(devices, options) {
  const b = bench(options);
  const w = createWorld({ circuit: await loadCircuit({ devices }), port: b.port, onEvent: () => {} });
  return { ...b, w, state: (id) => w.report()[id].state };
}

/* 电路里的定时刺激与运行中注入走同一条规范化：两处都要在固件启动 / 生效前失败 */
const rejected = (pattern) => (e) => e.code === 'SIM_CIRCUIT_INVALID' && pattern.test(e.message);
async function rejectsBoth(devices, stimulus, pattern, options) {
  await assert.rejects(loadCircuit({ devices, stimuli: [stimulus] }), rejected(pattern), `circuit stimulus ${JSON.stringify(stimulus)}`);
  const b = await world(devices, options);
  assert.throws(() => b.w.send(stimulus), rejected(pattern), `runtime send ${JSON.stringify(stimulus)}`);
  return b;
}

test('every action other than set declares how its arguments are checked', () => {
  for (const [type, def] of DEVICE_TYPES) {
    for (const action of def.actions ?? []) {
      if (action !== 'set') assert.equal(typeof def.validate?.[action], 'function', `${type}.${action}`);
    }
  }
});

test('the device catalogue exposes the formats of supported sample injection actions', () => {
  const catalogue = new Map(describeDevices().map((d) => [d.type, d]));
  const mic = catalogue.get('i2s-mic');
  assert.deepEqual(mic.actions, ['samples']);
  assert.deepEqual(mic.actionArgs.samples, {
    type: 'object', required: ['data'], properties: {
      data: { type: 'array', items: { type: 'integer', minimum: -32768, maximum: 32767 } },
    },
  });

  for (const [type, colors] of [['max30102', ['red', 'ir']], ['max30105', ['red', 'ir', 'green']]]) {
    const sensor = catalogue.get(type);
    assert.deepEqual(sensor.actions, ['set', 'push']);
    const push = sensor.actionArgs.push;
    assert.deepEqual(push.required, ['samples']);
    assert.equal(push.properties.samples.type, 'array');
    const item = push.properties.samples.items;
    assert.equal(item.type, 'object');
    assert.equal(item.additionalProperties, false);
    assert.deepEqual(Object.keys(item.properties), colors);
    for (const color of colors) {
      const [decimal, hex] = item.properties[color].anyOf;
      assert.deepEqual(decimal, { type: 'integer', minimum: 0, maximum: 0x3ffff });
      const matches = new RegExp(hex.pattern);
      for (const value of ['0', '0x3FFFF', '0X00003ffff', 'ffff']) assert.equal(matches.test(value), true, value);
      for (const value of ['', '-1', '0x40000', '0X1040000', '0xGG']) assert.equal(matches.test(value), false, value);
    }
  }
  assert.equal(catalogue.get('led').actionArgs, undefined);
});

/* ---------------- i2s-mic samples（原始缺陷：不给 data 时在模型里抛 "data is not iterable"） ---------------- */
const MIC = [{ id: 'mic', type: 'i2s-mic', pins: { bclk: 'B', ws: 'W', dout: 'D' }, bits: 16 }];

test('i2s-mic samples: missing or mistyped data is a structured input error naming device, action and argument', async () => {
  const b = await rejectsBoth(MIC, { device: 'mic', action: 'samples' }, /^device "mic" \(i2s-mic\) action "samples": "data" is required \(array of 16-bit signed PCM integers -32768\.\.32767\)$/);
  await rejectsBoth(MIC, { device: 'mic', action: 'samples', data: 'abc' }, /"data" must be an array of 16-bit signed PCM integers -32768\.\.32767, got "abc"/);
  await rejectsBoth(MIC, { device: 'mic', action: 'samples', data: [1, '2'] }, /"data"\[1\] = "2" is not integer -32768\.\.32767/);
  await rejectsBoth(MIC, { device: 'mic', action: 'samples', data: [0, null] }, /"data"\[1\] = null is not integer/);
  await rejectsBoth(MIC, { device: 'mic', action: 'samples', data: [40000] }, /"data"\[0\] = 40000 is not integer -32768\.\.32767/);
  /* 被拒的注入不进队列，会话照常继续 */
  b.w.pump(); b.advance(1000);
  assert.equal(b.state('mic').queued, 0);
});

test('i2s-mic samples: a valid block is queued', async () => {
  const b = await world(MIC);
  b.w.send({ device: 'mic', action: 'samples', data: [321, -654, 0] }); b.w.pump();
  assert.equal(b.state('mic').queued, 3);
  b.w.send({ device: 'mic', action: 'samples', data: [] }); b.w.pump();
  assert.equal(b.state('mic').queued, 3, 'an empty block queues nothing');
});

/* ---------------- 其余补上声明的动作 ---------------- */
test('analog play: rate and samples are required and typed; a valid waveform plays', async () => {
  const POT = [{ id: 'a', type: 'analog', pins: { pin: 'A0' } }];
  await rejectsBoth(POT, { device: 'a', action: 'play', samples: [1] }, /action "play": "rate" is required/);
  await rejectsBoth(POT, { device: 'a', action: 'play', rate: 1000 }, /action "play": "samples" is required/);
  await rejectsBoth(POT, { device: 'a', action: 'play', rate: '1000', samples: [1] }, /"rate" must be a number/);
  await rejectsBoth(POT, { device: 'a', action: 'play', rate: 0, samples: [1] }, /"rate" = 0 is invalid/);
  await rejectsBoth(POT, { device: 'a', action: 'play', rate: 1000, samples: [1, 9] }, /"samples"\[1\] = 9 is not number 0\.\.5/);
  const b = await world(POT);
  b.w.send({ device: 'a', action: 'play', rate: 1000, samples: [1, 2, 3] }); b.w.pump(); b.advance(5000);
  assert.equal(b.state('a').played, 3);
  assert.equal(b.state('a').volts, 3);
});

test('button hold: ms must be a duration; press takes no arguments and still works', async () => {
  const BTN = [{ id: 'btn', type: 'button', pins: { pin: 'D2' } }];
  await rejectsBoth(BTN, { device: 'btn', action: 'hold', ms: 'long' }, /action "hold": "ms" must be a number/);
  await rejectsBoth(BTN, { device: 'btn', action: 'hold', ms: -5 }, /"ms" = -5 is invalid \(number 0\.\.\d+\)/);
  const b = await world(BTN);
  b.w.send({ device: 'btn', action: 'hold', ms: 2 }); b.w.pump();
  assert.equal(b.state('btn').pressed, true);
  b.advance(3000);
  assert.equal(b.state('btn').pressed, false);
  b.w.send({ device: 'btn', action: 'press' }); b.w.pump();
  assert.deepEqual(b.state('btn'), { pressed: true, presses: 2 });
});

test('a key can be held for as long as the scenario needs: ten days on button, rotary-encoder and keypad', async () => {
  const DAY_US = 24 * 60 * 60 * 1_000_000; const ms = 10 * DAY_US / 1000;
  const cases = [
    [{ type: 'button', pins: { pin: 'D2' } }, { action: 'hold' }, (s) => s.pressed],
    [{ type: 'rotary-encoder', pins: { a: 'A', b: 'B', sw: 'S' } }, { action: 'hold' }, (s) => s.pressed],
    [{ type: 'keypad', keys: ['12'], pins: { r1: 'R1', c1: 'C1', c2: 'C2' } }, { action: 'hold', key: '1' }, (s) => s.pressed.length > 0],
    [{ type: 'keypad', keys: ['12'], pins: { r1: 'R1', c1: 'C1', c2: 'C2' } }, { action: 'type', keys: '1' }, (s) => s.pressed.length > 0],
  ];
  for (const [device, action, pressed] of cases) {
    const b = await world([{ id: 'k', ...device }]);
    b.w.send({ device: 'k', ...action, ms }); b.w.pump();
    b.advance(10 * DAY_US - 1000);
    assert.equal(pressed(b.state('k')), true, `${device.type} ${action.action}: still held 1 ms before the end`);
    b.advance(2000);
    assert.equal(pressed(b.state('k')), false, `${device.type} ${action.action}: released on time`);
  }
});

test('keypad: keys must be labels on this keypad, durations numbers; checked before scheduling', async () => {
  const PAD = [{ id: 'k', type: 'keypad', pins: { r1: 'R1', r2: 'R2', r3: 'R3', r4: 'R4', c1: 'C1', c2: 'C2', c3: 'C3', c4: 'C4' } }];
  await rejectsBoth(PAD, { device: 'k', action: 'press' }, /action "press": "key" is required \(keys: 1 2 3 A/);
  await rejectsBoth(PAD, { device: 'k', action: 'press', key: 'Z' }, /"key" = "Z" is not a key on this keypad/);
  await rejectsBoth(PAD, { device: 'k', action: 'press', key: { label: 1 } }, /"key" = \{"label":1\} is not a key/);
  await rejectsBoth(PAD, { device: 'k', action: 'hold', key: '5', ms: 'x' }, /action "hold": "ms" must be a number/);
  await rejectsBoth(PAD, { device: 'k', action: 'type' }, /action "type": "keys" is required/);
  await rejectsBoth(PAD, { device: 'k', action: 'type', keys: '12Z' }, /"keys\[2\]" = "Z" is not a key/);
  await rejectsBoth(PAD, { device: 'k', action: 'type', keys: '12', gap: -1 }, /"gap" = -1 is invalid/);
  const b = await world(PAD);
  b.w.send({ device: 'k', action: 'press', key: 5 }); b.w.pump();
  assert.deepEqual(b.state('k').pressed, ['5'], 'a number names the label it spells');
  b.w.send({ device: 'k', action: 'release' }); b.w.pump();
  b.w.send({ device: 'k', action: 'type', keys: '12', ms: 1, gap: 1 }); b.w.pump(); b.advance(10_000);
  assert.equal(b.state('k').presses, 3);
  assert.equal(b.state('k').last, '2');
});

test('rotary-encoder: a press without the sw pin and a rotate without detents fail at dispatch, not mid-run', async () => {
  const NO_SW = [{ id: 'e', type: 'rotary-encoder', pins: { a: 'A', b: 'B' } }];
  const WITH_SW = [{ id: 'e', type: 'rotary-encoder', pins: { a: 'A', b: 'B', sw: 'S' } }];
  await rejectsBoth(NO_SW, { device: 'e', action: 'press' }, /action "press": press needs the sw pin wired/);
  await rejectsBoth(NO_SW, { device: 'e', action: 'hold', ms: 10 }, /action "hold": hold needs the sw pin wired/);
  await rejectsBoth(WITH_SW, { device: 'e', action: 'rotate' }, /action "rotate": "detents" is required \(non-zero integer/);
  await rejectsBoth(WITH_SW, { device: 'e', action: 'rotate', detents: 2, speed: '10' }, /"speed" must be a number/);
  await rejectsBoth(WITH_SW, { device: 'e', action: 'hold', ms: null }, /"ms" must be a number/);
  const b = await world(WITH_SW);
  b.w.send({ device: 'e', action: 'rotate', detents: 2, speed: 100 }); b.w.pump(); b.advance(100_000);
  assert.equal(b.state('e').position, 2);
  b.w.send({ device: 'e', action: 'press' }); b.w.pump();
  assert.equal(b.state('e').pressed, true);
});

test('max30102 push: samples must be an array of {red?, ir?} 18-bit codes', async () => {
  const HR = [{ id: 'hr', type: 'max30102', pins: { sda: 'SDA', scl: 'SCL' } }];
  await rejectsBoth(HR, { device: 'hr', action: 'push' }, /action "push": "samples" is required/);
  await rejectsBoth(HR, { device: 'hr', action: 'push', samples: 5 }, /"samples" must be an array/);
  await rejectsBoth(HR, { device: 'hr', action: 'push', samples: [null] }, /"samples"\[0\] = null is not \{red\?, ir\?\}/);
  await rejectsBoth(HR, { device: 'hr', action: 'push', samples: [{ red: 1 }, { red: 'zz' }] }, /"samples"\[1\] = \{"red":"zz"\}/);
  await rejectsBoth(HR, { device: 'hr', action: 'push', samples: [{ green: 1 }] }, /"samples"\[0\]/);
  await rejectsBoth(HR, { device: 'hr', action: 'push', samples: [{ ir: 0x40000 }] }, /"samples"\[0\]/);
  await rejectsBoth(HR, { device: 'hr', action: 'push', samples: [{ ir: '0x40000' }] }, /"samples"\[0\]/);
  const b = await world(HR);
  b.w.send({ device: 'hr', action: 'push', samples: [{ red: 1000, ir: '0X00003ffff' }, {}] }); b.w.pump();
  assert.equal(b.state('hr').queued, 2);
});

test('vc0706 frame: exactly one of base64 data or a file', async () => {
  const CAM = [{ id: 'c', type: 'vc0706', pins: { tx: 'T', rx: 'R' } }];
  await rejectsBoth(CAM, { device: 'c', action: 'frame' }, /action "frame": give exactly one of "data" .* or "file" .*, got none/);
  await rejectsBoth(CAM, { device: 'c', action: 'frame', data: 'AA==', file: 'x.jpg' }, /got both/);
  await rejectsBoth(CAM, { device: 'c', action: 'frame', data: 42 }, /"data" must be a base64 string, got 42/);
  await rejectsBoth(CAM, { device: 'c', action: 'frame', data: 'not base64!' }, /"data" must be a base64 string/);
  await rejectsBoth(CAM, { device: 'c', action: 'frame', file: 7 }, /"file" must be a non-empty path string/);
  /* 文件参数的根目录规则见 media-roots.test.mjs；这里没给 mediaRoots，一律拒绝 */
  await rejectsBoth(CAM, { device: 'c', action: 'frame', file: 'frame.jpg' }, /action "frame": "file" reading host files is not allowed: no media root is configured/);
  const b = await world(CAM);
  b.w.send({ device: 'c', action: 'frame', data: Buffer.from('JPEGDATA').toString('base64') }); b.w.pump();
  assert.equal(b.state('c').frameBytes, 8);
  b.w.send({ device: 'c', action: 'frame', data: '' }); b.w.pump();
  assert.equal(b.state('c').frameBytes, 0, 'an empty frame clears the buffer');
});

test('paj7620 gesture: an inherited property name is not a gesture', async () => {
  const PAJ = [{ id: 'g', type: 'paj7620', pins: { sda: 'SDA', scl: 'SCL' } }];
  await rejectsBoth(PAJ, { device: 'g', action: 'gesture', name: 'toString' }, /action "gesture": gesture name must be one of up/);
  await rejectsBoth(PAJ, { device: 'g', action: 'gesture', name: '__proto__' }, /gesture name must be one of/);
});

/* ---------------- 全部动作：坏参数要么在 send 时被拒，要么被接受且运行中不抛错 ---------------- */
const NEEDS = {
  keypad: { pins: { r1: 'R1', r2: 'R2', r3: 'R3', r4: 'R4', c1: 'C1', c2: 'C2', c3: 'C3', c4: 'C4' } },
  'rotary-encoder': { pins: { a: 'A', b: 'B', sw: 'S' } },
  'serial-hmi': { pages: [{ name: 'p0', components: [{ name: 'b0', type: 'button', id: 1 }] }] },
  mcp2515: { oscillatorHz: 8_000_000 },
  'at-modem': { baud: 9600 },
  'uart-bridge': { baud: 9600, link: 'connection' },
  'uart-event': { baud: 9600, frames: '1=AA 55 01 55 AA' },
  'wifi-client': { ssid: 'phone-ap' },
};
const KEYS = ['data', 'samples', 'key', 'keys', 'ms', 'gap', 'rate', 'detents', 'speed', 'name', 'text', 'hex', 'bytes', 'file', 'address', 'command', 'code', 'id', 'uuid', 'handle', 'value', 'from', 'topic', 'payload', 'component', 'event', 'method', 'path', 'body', 'headers', 'minimumMs', 'bits', 'protocol', 'repeat', 'extended', 'rtr', 'qos', 'retain', 'host', 'port', 'timeout'];
const JUNK = [String.fromCharCode(97, 0, 98), '', null, 5, -1, 1e12, 'x', 'toString', '__proto__', true, {}, [], [null], ['a'], [{}], { a: 1 }];

test('no device action crashes on bad arguments: rejected at send with a SIM_ code, or accepted and run cleanly', async () => {
  const catalogue = new Map(describeDevices().map((d) => [d.type, d]));
  const crashes = []; let tried = 0;
  for (const [type, def] of DEVICE_TYPES) {
    const actions = (def.actions ?? []).filter((a) => a !== 'set');
    if (!actions.length) continue;
    const { pins: wired, ...params } = NEEDS[type] ?? {};
    const pins = wired ?? Object.fromEntries(catalogue.get(type).pins.map((p, i) => [p, `P${i}`]));
    const devices = [{ id: 'd', type, pins, ...params }];
    for (const action of actions) {
      for (const args of [{}, ...KEYS.flatMap((key) => JUNK.map((value) => ({ [key]: value })))]) {
        const b = await world(devices, { esp: type.startsWith('ble-') || type === 'wifi-client' });
        tried++;
        try { b.w.send({ device: 'd', action, ...args }); } catch (e) {
          if (!String(e.code).startsWith('SIM_')) crashes.push(`${type}.${action} send ${JSON.stringify(args)}: ${e.message}`);
          continue;
        }
        try { b.w.pump(); b.advance(50_000); b.w.pump(); } catch (e) { crashes.push(`${type}.${action} run ${JSON.stringify(args)}: ${e.code ?? 'no code'} ${e.message}`); }
      }
    }
  }
  assert.ok(tried > 1000, `${tried} calls`);
  assert.deepEqual(crashes.slice(0, 20), []);
});
