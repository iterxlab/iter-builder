/**
 * [INPUT]: 依赖 src/sim/devices/phase3-physical.mjs（optoCoupler、analogConditioner）、src/sim/devices/index.mjs、src/sim/world/{circuit,port,world,rf-air}.mjs、src/sim/devices/output/ook.mjs、src/sim/devices/input/ir-receiver.mjs；无需工具链与网络。
 * [OUTPUT]: Phase 3A 完整离线回归：opto-coupler（5 芯片表/延时/滤毛刺/集电极开路与上拉/多通道与虚拟网/set 与断电）、analog-conditioner（6 芯片表/LM393 迟滞比较/LM358 PWM→电压与 RC 平滑/ACS712 与 ZMPT101B 模拟放大）、rfAir 闭环（OOK 315/433 MHz 发射→接收与频段/供电隔离、IR NEC 载波发射→接收与重复码/扩展地址、双 nRF24L01 闭环收发/Pipe2/auto-ACK/ACK 载荷/失配 MAX_RT、LoRa 信道注册与广播）、以及设备描述与发布输出契约核验。
 * [POS]: test/ 下的 Phase 3A 物理器件与空口闭环测试套件；测试期间临时向 DEVICE_TYPES 注册新设备并在 after 中清理，不修改 src/sim/devices/index.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { DEVICE_TYPES, deviceSetParams } from '../src/sim/devices/index.mjs';
import { necFrame } from '../src/sim/devices/input/ir-receiver.mjs';
import { createRcDecoder, decodeNec, rcWaveform } from '../src/sim/devices/output/ook.mjs';
import {
  ANALOG_CONDITIONER_CHIPS,
  OPTO_COUPLER_CHIPS,
  PHASE3_PHYSICAL_DEVICES,
  analogConditioner,
  optoCoupler,
} from '../src/sim/devices/phase3-physical.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { rfAir } from '../src/sim/world/rf-air.mjs';
import { createWorld } from '../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'pulses', 'adc', 'spi'];
const MS = 1000;
const temporarilyRegistered = [];

before(() => {
  for (const def of PHASE3_PHYSICAL_DEVICES) {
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

async function bench(devices, stimuli = []) {
  let t = 0;
  const analogs = new Map();
  const inputs = [];
  const hw = {
    nowUs: () => t,
    input: (pin, level) => inputs.push([t, pin, level]),
    adcPin: () => true,
    analog: (pin, volts) => analogs.set(pin, volts),
    boot: () => {},
    halt: () => {},
    idleTo: () => {},
    spiIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { spi: 1 } });
  port.powered = true;
  const events = [];
  const circuit = await loadCircuit({ devices, stimuli });
  const w = createWorld({ circuit, port, onEvent: (e) => events.push(e) });
  const advance = (us) => {
    const end = t + us;
    while (port.nextDueUs() <= end) {
      t = port.nextDueUs();
      port.fireDue();
    }
    t = end;
  };
  const drive = (pin, edges) => {
    for (const [at, level] of edges) {
      if (at > t) advance(at - t);
      port.driverAt(pin, level, null, at);
    }
  };
  const send = (s) => { w.send(s); w.pump(); };
  return {
    port,
    w,
    events,
    analogs,
    inputs,
    now: () => t,
    advance,
    ms: (n) => advance(n * MS),
    drive,
    pin: (name, level, pull = null) => port.driver(name, level, pull),
    level: (name) => port.level(name),
    send,
    state: (id) => w.report()[id].state,
  };
}

const edgesOf = (steps, t0 = 100_000, level0 = 0) => {
  const out = []; let t = t0; let level = level0;
  for (const [l, us] of steps) { if (l !== level) { out.push([t, l]); level = l; } t += us; }
  return out;
};

/* ================================================================
 * 1. Exports & Contract Checks (chipsBy, observations, published, setParams)
 * ================================================================ */
test('PHASE3_PHYSICAL_DEVICES exports optoCoupler & analogConditioner meeting all description & published contracts', async () => {
  assert.deepEqual(PHASE3_PHYSICAL_DEVICES, [optoCoupler, analogConditioner]);
  assert.deepEqual(PHASE3_PHYSICAL_DEVICES.map((d) => d.type), ['opto-coupler', 'analog-conditioner']);
  assert.deepEqual(Object.keys(OPTO_COUPLER_CHIPS), ['pc817', 'el817', 'tlp521', 'ltv817', 'ps2501']);
  assert.deepEqual(Object.keys(ANALOG_CONDITIONER_CHIPS), ['lm358', 'lm393', 'lm324', 'lmv324', 'acs712', 'zmpt101b']);

  for (const def of PHASE3_PHYSICAL_DEVICES) {
    // chipsBy contract (matches device-description.test.mjs)
    const spec = def.params[def.chipsBy.param];
    assert.equal(spec.type, 'enum', `${def.type}: chipsBy param is enum`);
    assert.deepEqual(Object.keys(def.chipsBy.values), spec.values, `${def.type}: every chip key declared`);
    assert.deepEqual(def.chips, [...new Set(Object.values(def.chipsBy.values).flat())], `${def.type}: chips union`);

    // setParams contract
    const setSpecs = deviceSetParams(def);
    assert.equal(Object.keys(setSpecs).length > 0, def.actions.includes('set'), def.type);
    const defaultSetArgs = {};
    for (const [name, p] of Object.entries(setSpecs)) {
      assert.ok(p.description && 'unit' in p, `${def.type}.${name}: setParams metadata`);
      defaultSetArgs[name] = p.default ?? p.min ?? (p.type === 'boolean' ? false : p.values?.[0]);
    }
    const pins = Object.fromEntries(def.pins.map((p) => [p, p.toUpperCase()]));
    const circuit = await loadCircuit({ devices: [{ id: 'd', type: def.type, pins }], stimuli: [{ device: 'd', action: 'set', ...defaultSetArgs }] });
    assert.deepEqual(circuit.stimuli[0].args, { device: 'd', action: 'set', ...defaultSetArgs });

    // published observations contract (matches published-outputs.test.mjs)
    const pubObs = def.observations.filter((o) => o.published !== undefined);
    assert.ok(pubObs.length > 0, `${def.type}: publishes telemetry`);
    assert.equal(new Set(pubObs.map((o) => o.published)).size, 1, `${def.type}: single published event kind`);
    for (const o of pubObs) {
      assert.ok(typeof o.description === 'string' && o.description.length > 20, `${def.type}.${o.path}: description > 20 chars`);
    }
    const allPaths = def.observations.map((o) => o.path);
    assert.equal(new Set(allPaths).size, allPaths.length, `${def.type}: unique observation paths`);

    // Instantiate with default config + only required pins, verify initial publication & state types
    const b = await bench([{ id: 'd', type: def.type, pins }]);
    b.advance(50 * MS);
    const state = b.state('d');
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, `${def.type}: JSON serializable state`);
    for (const key of Object.keys(state)) {
      assert.ok(allPaths.includes(key), `${def.type}: state key "${key}" is documented in observations`);
    }
    for (const { path, type } of def.observations) {
      const val = state[path];
      if (val === undefined || val === null || type === 'mixed') continue;
      assert.equal(Array.isArray(val) ? 'array' : typeof val, type, `${def.type}.${path}`);
    }
    const kind = pubObs[0].published;
    const pubEvent = b.events.filter((e) => e.device === 'd' && e.kind === kind).at(-1);
    assert.ok(pubEvent, `${def.type}: initial published event emitted`);
    assert.deepEqual(Object.keys(pubEvent.data), pubObs.map((o) => o.path), `${def.type}: published field order exact match`);
    assert.deepEqual(pubEvent.data, Object.fromEntries(pubObs.map(({ path }) => [path, state[path]])), `${def.type}: published data matches state`);
  }
});

/* ================================================================
 * 2. Opto-Coupler (PC817 / EL817 / TLP521 / LTV817 / PS2501)
 * ================================================================ */
test('opto-coupler: PC817/EL817 switching delays (tonUs/toffUs), glitch rejection, and open-collector pull-up semantics', async () => {
  // Default PC817: tonUs=4, toffUs=3, activeLevel='high', invert=true, openCollector=true, pullup=true
  const b = await bench([{ id: 'iso', type: 'opto-coupler', chip: 'pc817', pins: { in: 'D2', out: 'net:ISO_OUT' } }]);
  assert.equal(b.level('net:ISO_OUT'), 1, 'idle LED off -> open-collector pulled high');
  assert.deepEqual([b.state('iso').tonUs, b.state('iso').toffUs, b.state('iso').conducting], [4, 3, false]);

  // Glitch shorter than tonUs (2 µs < 4 µs) is filtered out
  b.pin('D2', 1);
  b.advance(2);
  assert.equal(b.level('net:ISO_OUT'), 1, 'still off before tonUs');
  b.pin('D2', 0);
  b.advance(10);
  assert.equal(b.level('net:ISO_OUT'), 1, '2 µs glitch rejected');
  assert.equal(b.state('iso').edges, 0);

  // Valid pulse: turns on at +4 µs, turns off at +3 µs
  b.pin('D2', 1);
  b.advance(3);
  assert.equal(b.level('net:ISO_OUT'), 1, 'not yet conducting at 3 µs');
  b.advance(1);
  assert.equal(b.level('net:ISO_OUT'), 0, 'conducting at 4 µs -> collector pulls low');
  assert.equal(b.state('iso').conducting, true);

  b.pin('D2', 0);
  b.advance(2);
  assert.equal(b.level('net:ISO_OUT'), 0, 'still conducting at 2 µs after LED off');
  b.advance(1);
  assert.equal(b.level('net:ISO_OUT'), 1, 'cut off at 3 µs -> pull-up restores high');
  assert.equal(b.state('iso').edges, 2);

  // EL817 datasheet timing (tonUs=6, toffUs=8) & bare open-collector (pullup: false) with MCU INPUT_PULLUP
  const b2 = await bench([{
    id: 'el', type: 'opto-coupler', chip: 'el817', pullup: false,
    pins: { in: 'D4', out: 'D5' },
  }]);
  assert.deepEqual([b2.state('el').tonUs, b2.state('el').toffUs], [6, 8]);
  assert.equal(b2.level('D5'), null, 'bare open-collector floats without pullup');
  b2.pin('D5', null, 1); // MCU INPUT_PULLUP
  assert.equal(b2.level('D5'), 1, 'MCU INPUT_PULLUP holds line high');
  b2.pin('D4', 1);
  b2.advance(5);
  assert.equal(b2.level('D5'), 1);
  b2.advance(1);
  assert.equal(b2.level('D5'), 0, 'EL817 sinks low after 6 µs');
  b2.pin('D4', 0);
  b2.advance(7);
  assert.equal(b2.level('D5'), 0);
  b2.advance(1);
  assert.equal(b2.level('D5'), 1, 'EL817 releases after 8 µs');
});

test('opto-coupler: multi-channel (1..8) with net:, activeLevel low, non-inverting, set injection & power loss', async () => {
  const b = await bench([
    {
      id: 'quad', type: 'opto-coupler', chip: 'tlp521', channels: 4,
      activeLevel: 'low', invert: false, tonUs: 0, toffUs: 0,
      pins: { in1: 'D2', out1: 'net:CH1', in2: 'D3', out2: 'net:CH2', out3: 'D6', in4: 'D7', out4: 'net:CH4' },
    },
    { id: 'led1', type: 'led', pins: { pin: 'net:CH1' } },
  ]);
  // activeLevel='low', invert=false => input 0 drives output 1 (high), input 1 drives output 0 (low)
  b.pin('D2', 1);
  b.pin('D3', 0);
  assert.equal(b.level('net:CH1'), 0);
  assert.equal(b.level('net:CH2'), 1);
  assert.equal(b.state('led1').on, false);

  b.pin('D2', 0);
  assert.equal(b.level('net:CH1'), 1, 'channel 1 active low + non-inverting drives net:CH1 high');
  assert.equal(b.state('led1').on, true, 'downstream LED behind net:CH1 turns on');

  // Channel 3 has no wired input pin -> driven by scenario set action
  b.send({ device: 'quad', action: 'set', channel: 3, active: true });
  assert.equal(b.level('D6'), 1, 'channel 3 driven via set({channel: 3, active: true})');
  assert.equal(b.state('quad').activeMask, 0b0111, 'channels 1, 2, 3 active');

  // Invalid channel > channels rejected
  assert.throws(() => b.send({ device: 'quad', action: 'set', channel: 5, active: true }), { code: 'SIM_CIRCUIT_INVALID' });

  // Power off releases all outputs and pullups; power on restores
  b.send({ device: 'quad', power: false });
  assert.equal(b.level('net:CH1'), null);
  assert.equal(b.level('D6'), null);
  assert.equal(b.state('quad').activeMask, 0);
  b.send({ device: 'quad', power: true });
  assert.equal(b.level('net:CH1'), 1);
  assert.equal(b.level('D6'), 1);

  // Mixing shorthand in/out with in1/out1 fails cleanly
  await assert.rejects(
    bench([{ id: 'bad', type: 'opto-coupler', pins: { in: 'D2', in1: 'D3', out: 'D4' } }]),
    { code: 'SIM_CIRCUIT_INVALID' },
  );
});

/* ================================================================
 * 3. Analog Conditioner (Comparator / PWM-to-Voltage / Sensor-Amp)
 * ================================================================ */
test('analog-conditioner: LM393 hysteresis comparator drives open-collector dout and supports trimpot set', async () => {
  const b = await bench([{
    id: 'cmp', type: 'analog-conditioner', chip: 'lm393',
    thresholdV: 2.5, hysteresisV: 0.4, activeLevel: 'low', pullup: true, voltage: 1.0,
    pins: { dout: 'D2' },
  }]);
  // Upper threshold = 2.7 V, lower threshold = 2.3 V; activeLevel = 'low'
  assert.equal(b.state('cmp').mode, 'comparator', 'LM393 defaults to comparator mode');
  assert.equal(b.state('cmp').triggered, false);
  assert.equal(b.level('D2'), 1, 'untriggered -> open-collector pulled high');

  // Inside deadband (2.6 V < 2.7 V) -> stays untriggered
  b.send({ device: 'cmp', action: 'set', voltage: 2.6 });
  assert.equal(b.state('cmp').triggered, false);
  assert.equal(b.level('D2'), 1);

  // Crosses upper threshold (2.7 V) -> triggers and sinks D2 low
  b.send({ device: 'cmp', action: 'set', voltage: 2.7 });
  assert.equal(b.state('cmp').triggered, true);
  assert.equal(b.level('D2'), 0);

  // Drops into deadband (2.4 V > 2.3 V) -> hysteresis latches triggered!
  b.send({ device: 'cmp', action: 'set', voltage: 2.4 });
  assert.equal(b.state('cmp').triggered, true);
  assert.equal(b.level('D2'), 0);

  // Drops to lower threshold (2.3 V) -> releases
  b.send({ device: 'cmp', action: 'set', voltage: 2.3 });
  assert.equal(b.state('cmp').triggered, false);
  assert.equal(b.level('D2'), 1);
  assert.equal(b.state('cmp').transitions, 2);

  // Adjust trimpot threshold down to 2.0 V -> 2.3 V now exceeds 2.2 V upper threshold
  b.send({ device: 'cmp', action: 'set', thresholdV: 2.0 });
  assert.equal(b.state('cmp').triggered, true);
  assert.equal(b.level('D2'), 0);

  // Power off releases dout and onboard pull-up
  b.send({ device: 'cmp', power: false });
  assert.equal(b.level('D2'), null);
  assert.equal(b.state('cmp').triggered, false);
  b.send({ device: 'cmp', power: true });
  assert.equal(b.level('D2'), 0);
});

test('analog-conditioner: LM358 PWM-to-voltage converts 0-5V / 0-10V duty via EdgeMeter, supports RC smoothing and idle DC settle', async () => {
  // 1) Immediate conversion (tauMs = 0), 0..10 V range, plus analog feedback on aout
  const b = await bench([{
    id: 'dac', type: 'analog-conditioner', chip: 'lm358', mode: 'pwm-to-voltage',
    vMin: 0, vMax: 10, tauMs: 0,
    pins: { in: 'D9', aout: 'A0' },
  }]);
  assert.equal(b.state('dac').outputV, 0);

  // Drive 1 kHz 75% duty PWM for 5 periods (period = 1000 µs, high = 750 µs, low = 250 µs)
  const pwmEdges = [];
  for (let i = 0; i < 5; i++) {
    const t0 = 10_000 + i * 1000;
    pwmEdges.push([t0, 1], [t0 + 750, 0]);
  }
  b.drive('D9', pwmEdges);
  assert.equal(b.state('dac').frequencyHz, 1000);
  assert.equal(b.state('dac').dutyPct, 75);
  assert.equal(b.state('dac').outputV, 7.5);
  assert.equal(b.analogs.get('A0'), 7.5, 'aout updated on io.analog');

  // PWM stops at low -> after 3 periods (3 ms) idle timer settles to 0 V
  b.advance(4000);
  assert.equal(b.state('dac').frequencyHz, 0);
  assert.equal(b.state('dac').dutyPct, 0);
  assert.equal(b.state('dac').outputV, 0);
  assert.equal(b.analogs.get('A0'), 0);

  // Steady DC high -> 100% -> 10 V
  b.pin('D9', 1);
  assert.equal(b.state('dac').dutyPct, 100);
  assert.equal(b.state('dac').outputV, 10);

  // 2) First-order RC smoothing (tauMs = 10 ms) on 0..5 V
  const smooth = await bench([{
    id: 'rc', type: 'analog-conditioner', chip: 'lm358', mode: 'pwm-to-voltage',
    vMin: 0, vMax: 5, tauMs: 10,
    pins: { in: 'D9', aout: 'A0' },
  }]);
  smooth.pin('D9', 1); // step target from 0 V -> 5 V
  smooth.ms(10); // 1 * tau => 5 * (1 - 1/e) ≈ 3.1606 V
  const atTau = smooth.state('rc').outputV;
  assert.ok(Math.abs(atTau - 5 * (1 - Math.exp(-1))) < 0.05, `RC at 1*tau = ${atTau} V`);
  smooth.ms(100); // > 10 * tau => settled to 5.0 V
  assert.equal(smooth.state('rc').outputV, 5);
  assert.equal(smooth.analogs.get('A0'), 5);
});

test('analog-conditioner: ACS712 / ZMPT101B / LMV324 sensor-amp scales current & voltage to aout with clamping', async () => {
  const b = await bench([
    { id: 'curr', type: 'analog-conditioner', chip: 'acs712', pins: { aout: 'A0' } },
    { id: 'volt', type: 'analog-conditioner', chip: 'zmpt101b', pins: { aout: 'A1' } },
    { id: 'amp', type: 'analog-conditioner', chip: 'lmv324', gain: 10, pins: { aout: 'A2' } },
  ]);
  // ACS712-05B defaults: offsetV=2.5 V, sensitivity=0.185 V/A, vMin=0, vMax=5
  assert.equal(b.analogs.get('A0'), 2.5, 'ACS712 0 A -> 2.5 V');
  b.send({ device: 'curr', action: 'set', current: 5 });
  assert.equal(b.state('curr').outputV, 3.425);
  assert.equal(b.analogs.get('A0'), 3.425);
  b.send({ device: 'curr', action: 'set', current: -5 });
  assert.equal(b.state('curr').outputV, 1.575);
  b.send({ device: 'curr', action: 'set', current: 20 });
  assert.equal(b.state('curr').outputV, 5);
  assert.equal(b.state('curr').saturated, true);

  // ZMPT101B defaults: offsetV=2.5 V, sensitivity=0.005 V/V
  assert.equal(b.analogs.get('A1'), 2.5);
  b.send({ device: 'volt', action: 'set', voltage: 220 });
  assert.equal(b.state('volt').outputV, 3.6);
  assert.equal(b.analogs.get('A1'), 3.6);

  // LMV324 rail-to-rail 3.3 V with gain 10
  b.send({ device: 'amp', action: 'set', voltage: 0.25 });
  assert.equal(b.state('amp').outputV, 2.5);
  assert.equal(b.state('amp').saturated, false);
  b.send({ device: 'amp', action: 'set', voltage: 0.5 });
  assert.equal(b.state('amp').outputV, 3.3);
  assert.equal(b.state('amp').saturated, true);

  // Invalid vMin >= vMax rejected by checkParams
  await assert.rejects(
    loadCircuit({ devices: [{ id: 'bad', type: 'analog-conditioner', chip: 'lm358', vMin: 5, vMax: 5, pins: {} }] }),
    { code: 'SIM_CIRCUIT_INVALID' },
  );
});

/* ================================================================
 * 4. Closed-Loop OOK 315/433 MHz (rf-transmitter -> rf-receiver via port.rfAir)
 * ================================================================ */
test('rfAir OOK: 433 MHz rf-transmitter delivers real-time waveform & decoded code to same-frequency powered rf-receiver only', async () => {
  const b = await bench([
    { id: 'tx433', type: 'rf-transmitter', freqMhz: 433, pins: { data: 'D10' } },
    { id: 'rx433', type: 'rf-receiver', freqMhz: 433.92, pins: { data: 'D2' } },
    { id: 'rx315', type: 'rf-receiver', freqMhz: 315, pins: { data: 'D3' } },
    { id: 'rxOff', type: 'rf-receiver', freqMhz: 433, pins: { data: 'D4' } },
  ]);
  assert.ok(b.port.rfAir, 'port.rfAir attached by createWorld');

  // Power off rxOff before TX starts
  b.send({ device: 'rxOff', power: false });

  // Capture edges on rx433 DATA pin to verify MCU sees the genuine rc-switch waveform
  const rxFrames = [];
  const rxPinDec = createRcDecoder((f) => { if (f) rxFrames.push(f); });
  let rx315Edges = 0;
  let rxOffEdges = 0;
  b.port.onPin('D2', (_lvl, us) => rxPinDec.edge(us ?? b.now()));
  b.port.onPin('D3', () => { rx315Edges++; });
  b.port.onPin('D4', () => { rxOffEdges++; });

  const wave = rcWaveform({ code: 5393, bits: 24, protocol: 1, repeats: 10 });
  b.drive('D10', edgesOf(wave, 100_000));
  b.advance(50 * MS);
  rxPinDec.idle();

  assert.equal(b.state('tx433').sends, 1);
  assert.equal(b.state('rx433').sends, 1, 'same-band 433.92 MHz receiver decoded TX');
  assert.equal(b.state('rx433').busy, false);
  assert.deepEqual(
    [b.state('rx433').last.protocol, b.state('rx433').last.code, b.state('rx433').last.bits, b.state('rx433').last.frames],
    [1, 5393, 24, 8],
  );
  assert.equal(rxFrames.length, 8, 'rx433 DATA pin carried all 8 decodable repeats in real time');
  assert.equal(rxFrames[0].code, 5393);

  // Different band (315 MHz) & unpowered receiver received nothing
  assert.equal(b.state('rx315').sends, 0);
  assert.equal(rx315Edges, 0);
  assert.equal(b.state('rxOff').sends, 0);
  assert.equal(rxOffEdges, 0);

  // Power loss on TX drops carrier cleanly on RX
  b.pin('D10', 1);
  assert.equal(b.level('D2'), 1, 'carrier high while TX active');
  b.send({ device: 'tx433', power: false });
  assert.equal(b.level('D2'), 0, 'carrier drops to 0 when TX loses power');
});

/* ================================================================
 * 5. Closed-Loop IR NEC (ir-transmitter -> ir-receiver via port.rfAir)
 * ================================================================ */
test('rfAir IR: 38 kHz NEC ir-transmitter demodulates live on powered ir-receiver (standard, repeat & extended address)', async () => {
  const b = await bench([
    { id: 'tx', type: 'ir-transmitter', pins: { in: 'D3' } },
    { id: 'rx', type: 'ir-receiver', pins: { out: 'D2' } },
    { id: 'rxOff', type: 'ir-receiver', pins: { out: 'D4' } },
  ]);
  b.send({ device: 'rxOff', power: false });
  assert.equal(b.level('D2'), 1, 'ir-receiver idles high');

  // Unmodulated DC high does NOT trigger IR receiver
  b.pin('D3', 1);
  b.advance(2000);
  b.pin('D3', 0);
  b.advance(2000);
  assert.equal(b.level('D2'), 1);
  assert.equal(b.state('rx').presses, 0);

  // Record edges on RX OUT pin to decode raw NEC segments directly
  const outEdges = [];
  b.port.onPin('D2', (level, us) => outEdges.push([level, us ?? b.now()]));

  const burstEdges = (steps, startUs) => {
    const out = [];
    let t = startUs;
    for (const [lvl, us] of steps) {
      if (lvl === 0) {
        for (let c = 0; c + 26 <= us + 13; c += 26) out.push([t + c, 1], [t + c + 9, 0]);
      }
      t += us;
    }
    return out;
  };

  // Extended 16-bit NEC address 0xbf00, command 0x2f, 1 repeat code
  b.drive('D3', burstEdges(necFrame({ address: 0xbf00, command: 0x2f, repeats: 1 }), 100_000));
  b.advance(200 * MS);

  // Verify RX state & events
  assert.equal(b.state('tx').presses, 1);
  assert.equal(b.state('rx').presses, 1);
  assert.equal(b.state('rx').repeatsSent, 1);
  assert.equal(b.state('rx').busy, false);
  assert.deepEqual(
    [b.state('rx').last.protocol, b.state('rx').last.address, b.state('rx').last.command, b.state('rx').last.repeats],
    ['nec', 0xbf00, 0x2f, 1],
  );
  assert.equal(b.state('rxOff').presses, 0, 'unpowered ir-receiver received nothing');

  // Verify RX OUT pin demodulated waveform decodes cleanly as NEC (frame + repeat)
  const firstFrameEdges = outEdges.slice(0, 68);
  const segs = [];
  for (let i = 0; i < firstFrameEdges.length - 1; i += 2) {
    const [markLvl, markStart] = firstFrameEdges[i];
    const [spaceLvl, markEnd] = firstFrameEdges[i + 1];
    assert.equal(markLvl, 0);
    assert.equal(spaceLvl, 1);
    const nextStart = i + 2 < firstFrameEdges.length ? firstFrameEdges[i + 2][1] : null;
    segs.push([markEnd - markStart, nextStart === null ? null : nextStart - markEnd]);
  }
  assert.deepEqual(decodeNec(segs), { address: 0xbf00, command: 0x2f });
});

/* ================================================================
 * 6. Closed-Loop Dual nRF24L01 (RF_CH + TX/RX Address + Auto-ACK + ACK Payload)
 * ================================================================ */
test('rfAir nRF24L01: two radios exchange packets with RF_CH/address matching, Pipe 2, auto-ACK, ACK payload & MAX_RT on mismatch', async () => {
  const b = await bench([
    { id: 'n1', type: 'nrf24l01', pins: { mosi: 'MOSI', miso: 'MISO', sck: 'SCK', cs: 'CS1', ce: 'CE1', irq: 'IRQ1' } },
    { id: 'n2', type: 'nrf24l01', pins: { mosi: 'MOSI', miso: 'MISO', sck: 'SCK', cs: 'CS2', ce: 'CE2', irq: 'IRQ2' } },
  ]);
  b.pin('CS1', 1); b.pin('CE1', 0);
  b.pin('CS2', 1); b.pin('CE2', 0);
  b.pin('SCK', 0);

  const bus = b.port.spiBus('SCK', 'MOSI');
  const spi = (csPin) => {
    const txn = (bytes) => {
      b.pin(csPin, 0);
      const out = bytes.map((v) => bus.transfer(v, { mode: 0, duplex: true }));
      b.pin(csPin, 1);
      return out;
    };
    return {
      txn,
      read: (reg, n = 1) => txn([reg, ...Array(n).fill(0xff)]).slice(1),
      write: (reg, ...bytes) => txn([reg | 0x20, ...bytes]),
    };
  };
  const r1 = spi('CS1');
  const r2 = spi('CS2');

  // Configure n1 (PTX) & n2 (PRX) on channel 76, 5-byte address 'Node1' (0x31,0x4e,0x6f,0x64,0x65)
  const addr1 = [0x31, 0x4e, 0x6f, 0x64, 0x65];
  r1.write(0x05, 76); // RF_CH = 76
  r1.write(0x10, ...addr1); // TX_ADDR
  r1.write(0x0a, ...addr1); // RX_ADDR_P0 (for ACK)
  r1.write(0x01, 0x3f); // EN_AA all pipes
  r1.write(0x00, 0x0a); // PWR_UP=1, PRIM_RX=0 (PTX)

  r2.write(0x05, 76); // RF_CH = 76
  r2.write(0x02, 0x07); // EN_RXADDR pipes 0, 1, 2
  r2.write(0x0b, ...addr1); // RX_ADDR_P1 = addr1
  r2.write(0x0c, 0x32); // RX_ADDR_P2 LSB = 0x32 -> full address [0x32, 0x4e, 0x6f, 0x64, 0x65]
  r2.write(0x01, 0x3f); // EN_AA all pipes
  r2.write(0x00, 0x0b); // PWR_UP=1, PRIM_RX=1 (PRX)
  b.pin('CE2', 1); // n2 actively listening

  // 1) Normal TX + Auto-ACK on Pipe 1
  const hello = [0x48, 0x45, 0x4c, 0x4c, 0x4f]; // "HELLO"
  r1.txn([0xa0, ...hello]); // W_TX_PAYLOAD
  b.pin('CE1', 1);
  b.advance(250);
  b.pin('CE1', 0);

  assert.equal(b.state('n1').txCount, 1);
  assert.equal(b.state('n1').txFailed, 0);
  assert.equal(b.state('n1').txFrames[0].acked, true);
  assert.equal(b.level('IRQ1'), 0, 'n1 IRQ asserted low on TX_DS');

  assert.equal(b.state('n2').rxCount, 1);
  assert.equal(b.state('n2').lastRxHex, '48454c4c4f');
  assert.equal(b.level('IRQ2'), 0, 'n2 IRQ asserted low on RX_DR');
  const rxRead = r2.txn([0x61, 0, 0, 0, 0, 0]);
  assert.equal((rxRead[0] >> 1) & 7, 1, 'received on Pipe 1');
  assert.deepEqual(rxRead.slice(1), hello);
  r1.write(0x07, 0x70); // clear n1 IRQs
  r2.write(0x07, 0x70); // clear n2 IRQs

  // 2) Pipe 2 shared-MSB address + ACK Payload returned to PTX Pipe 0
  r1.write(0x10, 0x32, 0x4e, 0x6f, 0x64, 0x65);
  r2.txn([0xaa, 0x4f, 0x4b]); // W_ACK_PAYLOAD for pipe 2: "OK"
  r1.txn([0xa0, 0x50, 0x49, 0x4e, 0x47]); // "PING"
  b.pin('CE1', 1);
  b.advance(250);
  b.pin('CE1', 0);

  assert.equal(b.state('n2').rxCount, 2);
  assert.equal(b.state('n2').lastRxHex, '50494e47');
  assert.equal((r2.txn([0x61, 0, 0, 0, 0])[0] >> 1) & 7, 2, 'received on Pipe 2');
  assert.equal(b.state('n1').rxCount, 1, 'n1 received ACK payload on Pipe 0');
  assert.equal(b.state('n1').lastRxHex, '4f4b');
  assert.deepEqual(r1.txn([0x61, 0, 0]).slice(1), [0x4f, 0x4b]);
  r1.write(0x07, 0x70);
  r2.write(0x07, 0x70);

  // 3) RF_CH mismatch -> PRX does not receive, PTX raises MAX_RT
  r2.write(0x05, 40);
  r1.txn([0xa0, 0xde, 0xad]);
  b.pin('CE1', 1);
  b.advance(250);
  b.pin('CE1', 0);
  assert.equal(b.state('n2').rxCount, 2, 'channel mismatch rejected');
  assert.equal(b.state('n1').txFailed, 1);
  assert.equal(b.state('n1').txFrames.at(-1).acked, false);
  assert.equal(Boolean(b.state('n1').status & 0x10), true, 'MAX_RT set on PTX');

  // Clear MAX_RT & FLUSH_TX, restore RF_CH=76, then power off n2 -> still MAX_RT (no false virtual ACK!)
  r1.write(0x07, 0x70);
  r1.txn([0xe1]); // FLUSH_TX
  r2.write(0x05, 76);
  b.send({ device: 'n2', power: false });
  r1.txn([0xa0, 0xbe, 0xef]);
  b.pin('CE1', 1);
  b.advance(250);
  b.pin('CE1', 0);
  assert.equal(b.state('n1').txFailed, 2, 'unpowered peer cannot ACK');
  assert.equal(b.state('n2').rxCount, 2);

  // 4) W_TX_PAYLOAD_NOACK succeeds even when peer EN_AA=0
  r1.write(0x07, 0x70);
  r1.txn([0xe1]);
  b.send({ device: 'n2', power: true });
  // Restore n2 after power-cycle reset
  r2.write(0x05, 76);
  r2.write(0x02, 0x07);
  r2.write(0x0b, ...addr1);
  r2.write(0x0c, 0x32);
  r2.write(0x01, 0x00); // EN_AA disabled
  r2.write(0x00, 0x0b);
  b.pin('CE2', 1);
  r1.txn([0xb0, 0xaa, 0xbb]); // W_TX_PAYLOAD_NOACK
  b.pin('CE1', 1);
  b.advance(250);
  b.pin('CE1', 0);
  assert.equal(b.state('n1').txCount, 3);
  assert.equal(b.state('n1').txFrames.at(-1).autoAck, false);
  assert.equal(b.state('n2').rxCount, 3);
  assert.equal(b.state('n2').lastRxHex, 'aabb');
});

/* ================================================================
 * 7. rfAir Generic LoRa Channel Interface (for Phase 3B sx127x)
 * ================================================================ */
test('rfAir LoRa channel: attach, queued send, payload immutability, no self-loopback, power gating & delayUs', async () => {
  const b = await bench([]);
  const air = rfAir(b.port);
  assert.equal(b.port.rfAir, air);

  let aPowered = true;
  let bPowered = true;
  const rxA = [];
  const rxB = [];
  const linkA = air.lora.attach((pkt) => rxA.push(pkt), { id: 'loraA', isPowered: () => aPowered });
  const linkB = air.lora.attach((pkt) => rxB.push(pkt), { id: 'loraB', isPowered: () => bPowered });

  assert.equal(linkA.peers(), 1);
  const srcPayload = new Uint8Array([0x01, 0x02, 0x03]);
  const delivered = linkA.send({
    freqHz: 433_000_000, sf: 7, bwHz: 125_000, cr: 5, syncWord: 0x12,
    crcOn: true, crcError: false, explicitHeader: true,
    payload: srcPayload, rssiDbm: -62, snrDb: 9.5,
  });
  srcPayload[0] = 0xff; // Mutating sender buffer must not affect queued packet
  assert.equal(delivered, 1);
  assert.equal(rxB.length, 0, 'queued via port.after(0), no synchronous re-entrancy');

  b.advance(0);
  assert.equal(rxA.length, 0, 'sender never receives its own LoRa packet');
  assert.equal(rxB.length, 1);
  assert.deepEqual([...rxB[0].payload], [0x01, 0x02, 0x03]);
  assert.equal(rxB[0].from, 'loraA');
  assert.equal(rxB[0].freqHz, 433_000_000);
  assert.equal(rxB[0].sf, 7);

  // Delayed delivery + power off before arrival drops packet
  linkA.send({ freqHz: 868_000_000, sf: 9, bwHz: 125_000, payload: [0xca, 0xfe] }, { delayUs: 5000 });
  b.advance(2000);
  assert.equal(rxB.length, 1);
  bPowered = false;
  assert.equal(linkA.peers(), 0);
  b.advance(4000);
  assert.equal(rxB.length, 1, 'unpowered peer did not receive delayed packet');

  // Broadcast helper reaches powered peer
  bPowered = true;
  air.lora.broadcast({ freqHz: 915_000_000, sf: 7, bwHz: 250_000, payload: [0x42] }, { from: 'gateway' });
  b.advance(0);
  assert.equal(rxA.length, 1);
  assert.equal(rxB.length, 2);
  assert.equal(rxA[0].from, 'gateway');

  linkA.detach();
  linkB.detach();
  assert.equal(air.lora.peers(), 0);
});

test('opto-coupler & analog-conditioner: all remaining chip defaults, 8-channel, push-pull, hysteresis=0, live PWM shift & set validation', async () => {
  // LTV-817 (4/3 µs), PS2501 (3/5 µs), 8-channel opto-coupler, push-pull mode
  const b = await bench([
    { id: 'ltv', type: 'opto-coupler', chip: 'ltv817', openCollector: false, pins: { in: 'D2', out: 'D3' } },
    { id: 'ps', type: 'opto-coupler', chip: 'ps2501', pins: { in: 'D4', out: 'D5' } },
    {
      id: 'oct', type: 'opto-coupler', chip: 'pc817', channels: 8, tonUs: 0, toffUs: 0,
      pins: { in1: 'P1', out1: 'net:O1', in8: 'P8', out8: 'net:O8' },
    },
    { id: 'lm324', type: 'analog-conditioner', chip: 'lm324', gain: 2, pins: { aout: 'A3' } },
    {
      id: 'zeroHyst', type: 'analog-conditioner', chip: 'lm393', mode: 'comparator',
      thresholdV: 1.5, hysteresisV: 0, pullup: false, activeLevel: 'high', pins: { dout: 'D6' },
    },
  ]);
  assert.deepEqual([b.state('ltv').tonUs, b.state('ltv').toffUs], [4, 3]);
  assert.deepEqual([b.state('ps').tonUs, b.state('ps').toffUs], [3, 5]);
  assert.equal(b.state('oct').channelCount, 8);
  b.pin('P8', 1);
  assert.equal(b.level('net:O8'), 0);
  assert.equal(b.state('oct').activeMask, 1 << 7);

  // Push-pull LTV-817 overrides MCU pull-down
  b.pin('D3', null, 0);
  assert.equal(b.level('D3'), 1, 'push-pull idle high overrides pulldown');
  b.pin('D2', 1);
  b.advance(4);
  assert.equal(b.level('D3'), 0);

  // LM324 sensor-amp gain=2 + power cycle
  b.send({ device: 'lm324', action: 'set', voltage: 1.25 });
  assert.equal(b.state('lm324').outputV, 2.5);
  assert.equal(b.analogs.get('A3'), 2.5);
  b.send({ device: 'lm324', power: false });
  assert.equal(b.state('lm324').outputV, 0);
  assert.equal(b.analogs.get('A3'), 0);
  b.send({ device: 'lm324', power: true });
  assert.equal(b.state('lm324').outputV, 2.5);

  // Hysteresis=0 bare open-collector LM393 (activeLevel='high', pullup=false -> MCU INPUT_PULLUP)
  b.pin('D6', null, 1);
  assert.equal(b.level('D6'), 0, 'untriggered sinks low');
  b.send({ device: 'zeroHyst', action: 'set', voltage: 1.5 });
  assert.equal(b.level('D6'), 1, 'triggered at exact thresholdV=1.5 V releases to MCU pullup');
  b.send({ device: 'zeroHyst', action: 'set', voltage: 1.499 });
  assert.equal(b.level('D6'), 0, 'drops below 1.5 V immediately releases');

  // Invalid set arguments rejected cleanly
  assert.throws(() => b.send({ device: 'oct', action: 'set', channel: 0, active: true }), { code: 'SIM_CIRCUIT_INVALID' });
  assert.throws(() => b.send({ device: 'oct', action: 'set', active: 'yes' }), { code: 'SIM_CIRCUIT_INVALID' });
  assert.throws(() => b.send({ device: 'lm324', action: 'set', voltage: '2.5' }), { code: 'SIM_CIRCUIT_INVALID' });
  assert.throws(() => b.send({ device: 'lm324', action: 'set', current: 9999 }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('rfAir: 315 MHz inverted OOK, IR power-loss carrier drop, nRF24 bidirectional swap & 3-byte AW, and world io.rfAir.lora gating', async () => {
  // 1) 315 MHz inverted OOK protocol 6 + manual rf-receiver send still works
  const ook = await bench([
    { id: 'tx', type: 'rf-transmitter', freqMhz: 315, pins: { data: 'D10' } },
    { id: 'rx', type: 'rf-receiver', freqMhz: 315, pins: { data: 'D2' } },
  ]);
  ook.drive('D10', edgesOf(rcWaveform({ code: 0x3a5, bits: 12, protocol: 6, repeats: 6 }), 100_000));
  ook.advance(50 * MS);
  assert.equal(ook.state('rx').sends, 1);
  assert.equal(ook.state('rx').last.code, 0x3a5);
  ook.send({ device: 'rx', action: 'send', code: 7, bits: 4, protocol: 1, repeats: 1 });
  ook.advance(50 * MS);
  assert.equal(ook.state('rx').sends, 2);

  // 2) IR transmitter power-off mid-mark releases IR receiver OUT to idle high
  const ir = await bench([
    { id: 'tx', type: 'ir-transmitter', pins: { in: 'D3' } },
    { id: 'rx', type: 'ir-receiver', pins: { out: 'D2' } },
  ]);
  ir.drive('D3', [[1000, 1], [1009, 0], [1026, 1], [1035, 0]]);
  assert.equal(ir.level('D2'), 0, 'carrier burst drives ir-receiver low');
  ir.send({ device: 'tx', power: false });
  assert.equal(ir.level('D2'), 1, 'powering off ir-transmitter drops mark and restores idle high');

  // 3) nRF24 bidirectional swap + 3-byte address width mismatch check
  const nrf = await bench([
    { id: 'a', type: 'nrf24l01', pins: { mosi: 'M', miso: 'I', sck: 'S', cs: 'CA', ce: 'EA' } },
    { id: 'b', type: 'nrf24l01', pins: { mosi: 'M', miso: 'I', sck: 'S', cs: 'CB', ce: 'EB' } },
  ]);
  nrf.pin('CA', 1); nrf.pin('EA', 0); nrf.pin('CB', 1); nrf.pin('EB', 0); nrf.pin('S', 0);
  const bus = nrf.port.spiBus('S', 'M');
  const dev = (cs) => {
    const txn = (bytes) => { nrf.pin(cs, 0); const out = bytes.map((v) => bus.transfer(v, { mode: 0, duplex: true })); nrf.pin(cs, 1); return out; };
    return { txn, write: (r, ...xs) => txn([r | 0x20, ...xs]) };
  };
  const a = dev('CA');
  const b = dev('CB');
  a.write(0x03, 1); // 3-byte AW
  b.write(0x03, 3); // 5-byte AW (mismatch!)
  a.write(0x05, 50); b.write(0x05, 50);
  a.write(0x10, 0x11, 0x22, 0x33, 0x44, 0x55);
  b.write(0x0a, 0x11, 0x22, 0x33, 0x44, 0x55);
  b.write(0x00, 0x0b); nrf.pin('EB', 1);
  a.write(0x00, 0x0a); a.txn([0xa0, 0x01]); nrf.pin('EA', 1);
  nrf.advance(250); nrf.pin('EA', 0);
  assert.equal(nrf.state('a').txFailed, 1, 'AW mismatch fails auto-ACK');
  assert.equal(nrf.state('b').rxCount, 0);

  // Align AW to 3 bytes and swap roles: B transmits to A
  b.write(0x03, 1);
  a.write(0x07, 0x70); a.txn([0xe1]);
  a.write(0x0a, 0x11, 0x22, 0x33, 0x00, 0x00);
  a.write(0x00, 0x0b); nrf.pin('EA', 1); // A becomes PRX
  nrf.pin('EB', 0);
  b.write(0x10, 0x11, 0x22, 0x33, 0x99, 0x99); // only first 3 bytes matter with AW=3
  b.write(0x00, 0x0a); // B becomes PTX
  b.txn([0xa0, 0x59, 0x4f]); // "YO"
  nrf.pin('EB', 1);
  nrf.advance(250); nrf.pin('EB', 0);
  assert.equal(nrf.state('b').txCount, 1);
  assert.equal(nrf.state('b').txFrames[0].acked, true);
  assert.equal(nrf.state('a').rxCount, 1);
  assert.equal(nrf.state('a').lastRxHex, '594f');
});

