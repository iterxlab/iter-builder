/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、设备世界、h-bridge 与 dc-motor 模型；手动时钟，不需要固件与工具链。
 * [OUTPUT]: 直流电机一阶近似与 H 桥输出脚的离线回归：直接接两只脚时的一阶上升（t=τ 时 63.2%）、反转、制动与滑行衰减、圈数积分、
 *           供电电压比例、断电停转；H 桥按真值表驱动输出脚（正/反/高低轨制动/高阻），覆盖 L293D 的每对使能、TA6586 与两家 L9110S，
 *           TB6612 PWM 经虚拟网驱动电机得到按占空比的稳态转速；DRV8837/A4950 全部输入行、nSLEEP 下拉与 tied 参数、IBT-2 半桥各自使能、L298P DIR/PWM、chipsBy 目录。
 * [POS]: test/sim 的电机执行端证据。含串行锁存至 L293D 与板载反相器至 L293DD 的真实虚拟网联动。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { simDevices } from '../../src/index.mjs';

async function world(devices) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges', 'pulses'], resolve: (n) => (/^D\d+$/.test(n) ? n : null), hw });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  return {
    port, w, events,
    state: (id) => w.report()[id].state,
    now: () => t,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    set: (pin, level) => port.driver(pin, level, null),
  };
}

const motor = (extra = {}) => ({ id: 'm', type: 'dc-motor', pins: { m1: 'D5', m2: 'D6' }, noLoadRpm: 200, tauMs: 100, ...extra });
const near = (actual, expected, tolerance, what) => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} vs ${expected} ± ${tolerance}`);

test('dc-motor: first-order rise reaches 63.2 % of no-load speed after one time constant', async () => {
  const b = await world([motor()]);
  b.set('D6', 0); b.set('D5', 1);
  b.advance(100_000);
  const s = b.state('m');
  near(s.rpm, 200 * (1 - Math.exp(-1)), 0.05, 'rpm at τ');
  assert.equal(s.direction, 'forward');
  assert.equal(s.drive, 'forward');
  b.advance(900_000);
  near(b.state('m').rpm, 200, 0.02, 'steady rpm');
  /* 圈数 = ∫ω dt：200 rpm × 1 s 减去起步亏损 τ·(1−e^{−t/τ})，再换算成转 */
  const expected = (200 / 60) * (1 - 0.1 * (1 - Math.exp(-10)));
  near(b.state('m').revolutions, expected, 1e-6, 'revolutions');
});

test('dc-motor: reversed terminals spin backwards, brake stops with τ, coast decays slower', async () => {
  const b = await world([motor({ coastTauMs: 400 })]);
  b.set('D5', 0); b.set('D6', 1);
  b.advance(1_000_000);
  near(b.state('m').rpm, -200, 0.02, 'reverse steady');
  assert.equal(b.state('m').direction, 'reverse');
  b.set('D5', 1);
  b.advance(100_000);
  near(b.state('m').rpm, -200 * Math.exp(-1), 0.05, 'brake after τ');
  assert.equal(b.state('m').drive, 'brake');
  b.set('D5', 0); b.advance(1_000_000);
  b.set('D5', null); b.set('D6', null);
  const before = b.state('m').rpm;
  b.advance(100_000);
  near(b.state('m').rpm, before * Math.exp(-100 / 400), 0.05, 'coast decays with coastTauMs');
  assert.equal(b.state('m').drive, 'coast');
});

test('dc-motor: speed scales with the supply against the rated voltage; power off stops it', async () => {
  const b = await world([motor({ ratedVolts: 6, volts: 3 })]);
  b.set('D6', 0); b.set('D5', 1);
  b.advance(2_000_000);
  near(b.state('m').rpm, 100, 0.02, 'half supply → half no-load speed');
  assert.equal(b.state('m').motorRpm, b.state('m').rpm * 48, 'motor shaft = output × gear ratio');
  b.w.send({ device: 'm', power: false }); b.w.pump();
  assert.equal(b.state('m').rpm, 0);
});

test('h-bridge drives its output pins from the truth table: forward, reverse, brake low, coast high impedance', async () => {
  const b = await world([{ id: 'drv', type: 'h-bridge', chip: 'tb6612fng', pins: { ain1: 'D2', ain2: 'D3', pwma: 'D4', ao1: 'net:A1', ao2: 'net:A2' } }]);
  const out = () => [b.port.level('net:A1'), b.port.level('net:A2')];
  b.set('D4', 1);
  b.set('D2', 1); b.set('D3', 0);
  assert.deepEqual(out(), [1, 0]);
  b.set('D2', 0); b.set('D3', 1);
  assert.deepEqual(out(), [0, 1]);
  b.set('D2', 1);
  assert.deepEqual(out(), [0, 0], 'short brake: both ends on the same rail');
  b.set('D2', 0); b.set('D3', 0);
  assert.deepEqual(out(), [null, null], 'coast: outputs off');
});

test('TB6612 PWM through virtual nets gives a duty-proportional steady speed', async () => {
  const b = await world([
    { id: 'drv', type: 'h-bridge', chip: 'tb6612fng', pins: { ain1: 'D2', ain2: 'D3', pwma: 'D4', ao1: 'net:A1', ao2: 'net:A2' } },
    { id: 'm', type: 'dc-motor', pins: { m1: 'net:A1', m2: 'net:A2' }, noLoadRpm: 200, tauMs: 100 },
  ]);
  b.set('D2', 1); b.set('D3', 0);
  /* 20 kHz、50 %：PWM 低电平时 TB6612 短路制动，平均驱动一半 */
  for (let i = 0; i < 20_000; i++) { b.set('D4', 1); b.advance(25); b.set('D4', 0); b.advance(25); }
  near(b.state('m').rpm, 100, 1, '50 % duty');
  assert.equal(b.state('m').direction, 'forward');
  near(b.state('m').dutyPct, 50, 1, 'measured drive duty');
});

/* The manufacturers use the same L9110S label and pin names but specify different stop states. */
for (const [chip, input, output, lowLow, highHigh] of [
  ['ta6586', ['fi', 'bi'], ['fo', 'bo'], [null, null], [0, 0]],
  ['l9110s-hgsemi', ['ia', 'ib'], ['oa', 'ob'], [null, null], [0, 0]],
  ['l9110s-umw', ['ia', 'ib'], ['oa', 'ob'], [0, 0], [1, 1]],
]) {
  test(`h-bridge ${chip} drives the documented rails for all four input rows`, async () => {
    const b = await world([{ id: 'drv', type: 'h-bridge', chip, pins: {
      [input[0]]: 'D2', [input[1]]: 'D3', [output[0]]: 'net:OUT1', [output[1]]: 'net:OUT2',
    } }]);
    const read = () => [b.port.level('net:OUT1'), b.port.level('net:OUT2')];
    assert.deepEqual(read(), [null, null], 'the table requires driven input levels');
    for (const [a, d, rails, direction] of [
      [0, 0, lowLow, lowLow[0] === null ? 'coast' : 'brake'],
      [1, 0, [1, 0], 'forward'], [0, 1, [0, 1], 'reverse'], [1, 1, highHigh, 'brake'],
    ]) {
      b.set('D2', a); b.set('D3', d);
      assert.deepEqual(read(), rails, `input ${a}${d}`);
      assert.equal(b.state('drv').a.direction, direction);
    }
  });
}

test('h-bridge l293d has two independently enabled pairs and preserves both brake rails', async () => {
  const b = await world([{ id: 'drv', type: 'h-bridge', chip: 'l293d', pins: {
    '1a': 'D2', '2a': 'D3', '12en': 'D4', '3a': 'D5', '4a': 'D6', '34en': 'D7',
    '1y': 'net:OUT1', '2y': 'net:OUT2', '3y': 'net:OUT3', '4y': 'net:OUT4',
  } }]);
  const read = () => [1, 2, 3, 4].map((n) => b.port.level(`net:OUT${n}`));
  b.set('D2', 1); b.set('D3', 0); b.set('D5', 0); b.set('D6', 1);
  assert.deepEqual(read(), [null, null, null, null], 'floating enables do not imply jumpers');
  b.set('D4', 0); b.set('D7', 1);
  assert.deepEqual(read(), [null, null, 0, 1]);
  b.set('D4', 1); b.set('D7', 0);
  assert.deepEqual(read(), [1, 0, null, null]);
  b.set('D3', 1);
  assert.deepEqual(read(), [1, 1, null, null], 'high-side brake');
  assert.equal(b.state('drv').a.direction, 'brake');
  b.set('D2', 0); b.set('D3', 0);
  assert.deepEqual(read(), [0, 0, null, null], 'low-side brake');
  await assert.rejects(world([{ id: 'drv', type: 'h-bridge', chip: 'l293d', pins: { '1a': 'D2', '2a': 'D3' } }]),
    (e) => e.code === 'SIM_CIRCUIT_INVALID' && /12en/.test(e.message));
});

test('h-bridge directory describes complete wiring; bare L9110S does not choose a manufacturer', async () => {
  const d = simDevices().find(({ type }) => type === 'h-bridge');
  assert.equal(d.variants.by, 'chip');
  assert.deepEqual(d.variants.pins.ta6586, { channels: { a: ['fi', 'bi'] }, outputs: { a: ['fo', 'bo'] }, optional: {} });
  assert.deepEqual(d.variants.pins.l293d, {
    channels: { a: ['1a', '2a', '12en'], b: ['3a', '4a', '34en'] },
    outputs: { a: ['1y', '2y'], b: ['3y', '4y'] }, optional: {},
  });
  for (const chip of ['l9110s-hgsemi', 'l9110s-umw']) {
    assert.deepEqual(d.variants.pins[chip], { channels: { a: ['ia', 'ib'] }, outputs: { a: ['oa', 'ob'] }, optional: {} });
  }
  await assert.rejects(world([{ id: 'drv', type: 'h-bridge', chip: 'l9110s', pins: { ia: 'D2', ib: 'D3' } }]),
    (e) => e.code === 'SIM_CIRCUIT_INVALID' && /l9110s/.test(e.message));
});

/* DRV8837 Table 7-1 and A4950 PWM Control Truth Table: 00 coast (Z/Z), 01 reverse, 10 forward, 11 low-side brake */
for (const [chip, pins, outputs, enable] of [
  ['drv8837', ['in1', 'in2'], ['out1', 'out2'], 'nsleep'],
  ['a4950', ['ain1', 'ain2'], ['aout1', 'aout2'], null],
]) {
  test(`h-bridge ${chip} drives the documented rails for every input row`, async () => {
    const b = await world([{ id: 'drv', type: 'h-bridge', chip, pins: {
      [pins[0]]: 'D2', [pins[1]]: 'D3', [outputs[0]]: 'net:OUT1', [outputs[1]]: 'net:OUT2', ...(enable ? { [enable]: 'D4' } : {}),
    } }]);
    const read = () => [b.port.level('net:OUT1'), b.port.level('net:OUT2')];
    if (enable) b.set('D4', 1);
    assert.deepEqual(read(), [null, null], 'undriven inputs read low through the internal pull-downs: coast');
    for (const [a, d, rails, direction] of [
      [0, 0, [null, null], 'coast'], [1, 0, [1, 0], 'forward'], [0, 1, [0, 1], 'reverse'], [1, 1, [0, 0], 'brake'],
    ]) {
      b.set('D2', a); b.set('D3', d);
      assert.deepEqual(read(), rails, `input ${a}${d}`);
      assert.equal(b.state('drv').a.direction, direction);
    }
    if (enable) {
      b.set('D2', 1); b.set('D3', 0); b.set('D4', 0);
      assert.deepEqual(read(), [null, null], 'nSLEEP low: sleep, outputs released');
      assert.equal(b.state('drv').a.direction, 'coast');
    }
  });
}

test('h-bridge drv8837: an unconnected nSLEEP stays asleep (internal pull-down) unless the circuit ties it to a rail', async () => {
  const floating = await world([{ id: 'drv', type: 'h-bridge', chip: 'drv8837', pins: { in1: 'D2', in2: 'D3' } }]);
  floating.set('D2', 1); floating.set('D3', 0);
  assert.equal(floating.state('drv').a.direction, 'coast');
  const tied = await world([{ id: 'drv', type: 'h-bridge', chip: 'drv8837', tied: { nsleep: 1 }, pins: { in1: 'D2', in2: 'D3' } }]);
  tied.set('D2', 1); tied.set('D3', 0);
  assert.equal(tied.state('drv').a.direction, 'forward');
});

test('h-bridge tied inputs: only control inputs, only 0/1, never also wired; they replace a required wire', async () => {
  const bad = [
    [{ chip: 'drv8837', tied: { out1: 1 }, pins: { in1: 'D2', in2: 'D3' } }, /not a control input/],
    [{ chip: 'drv8837', tied: { nsleep: 'high' }, pins: { in1: 'D2', in2: 'D3' } }, /must be 0 or 1/],
    [{ chip: 'drv8837', tied: [1], pins: { in1: 'D2', in2: 'D3' } }, /must be an object/],
    [{ chip: 'drv8837', tied: { nsleep: 1 }, pins: { in1: 'D2', in2: 'D3', nsleep: 'D4' } }, /both wired and tied/],
  ];
  for (const [device, message] of bad) {
    await assert.rejects(world([{ id: 'drv', type: 'h-bridge', ...device }]), (e) => e.code === 'SIM_CIRCUIT_INVALID' && message.test(e.message), JSON.stringify(device));
  }
  /* L293D 的使能没有模块默认接法：必须接线，或者在电路里声明它接在电源轨上 */
  const b = await world([{ id: 'drv', type: 'h-bridge', chip: 'l293d', tied: { '12en': 1 }, pins: { '1a': 'D2', '2a': 'D3' } }]);
  b.set('D2', 0); b.set('D3', 1);
  assert.equal(b.state('drv').a.direction, 'reverse');
});

test('h-bridge btn7960 (IBT-2): each half bridge follows its own INH/IN, a released half leaves the motor coasting', async () => {
  const b = await world([{ id: 'drv', type: 'h-bridge', chip: 'btn7960', pins: {
    rpwm: 'D2', lpwm: 'D3', r_en: 'D4', l_en: 'D5', mplus: 'net:MP', mminus: 'net:MM',
  } }]);
  const read = () => [b.port.level('net:MP'), b.port.level('net:MM')];
  for (const [levels, rails, direction] of [
    [{ D4: 1, D5: 1, D2: 1, D3: 0 }, [1, 0], 'forward'],
    [{ D2: 0, D3: 1 }, [0, 1], 'reverse'],
    [{ D2: 0, D3: 0 }, [0, 0], 'brake'],
    [{ D2: 1, D3: 1 }, [1, 1], 'brake'],
    [{ D5: 0, D2: 1 }, [1, null], 'coast'],
    [{ D2: 0 }, [0, null], 'coast'],
    [{ D4: 0, D5: 1, D3: 1 }, [null, 1], 'coast'],
    [{ D3: 0 }, [null, 0], 'coast'],
    [{ D5: 0 }, [null, null], 'coast'],
  ]) {
    for (const [pin, level] of Object.entries(levels)) b.set(pin, level);
    assert.deepEqual(read(), rails, JSON.stringify(levels));
    assert.equal(b.state('drv').a.direction, direction, JSON.stringify(levels));
  }
  /* 用户手册把 R_EN/L_EN 接 5 V：没接到 MCU 视为高 */
  const jumpered = await world([{ id: 'drv', type: 'h-bridge', chip: 'btn7960', pins: { rpwm: 'D2', lpwm: 'D3' } }]);
  jumpered.set('D2', 0); jumpered.set('D3', 1);
  assert.equal(jumpered.state('drv').a.direction, 'reverse');
});

test('h-bridge l298p-dir-pwm: PWM low coasts, PWM high runs in the DIR direction; PWM duty is the driving fraction', async () => {
  const b = await world([
    { id: 'drv', type: 'h-bridge', chip: 'l298p-dir-pwm', pins: { dira: 'D2', pwma: 'D3', dirb: 'D4', pwmb: 'D5', out1: 'net:A1', out2: 'net:A2' } },
    { id: 'm', type: 'dc-motor', pins: { m1: 'net:A1', m2: 'net:A2' } },
  ]);
  const read = () => [b.port.level('net:A1'), b.port.level('net:A2')];
  b.set('D2', 1); b.set('D3', 0); b.set('D4', 0); b.set('D5', 1);
  assert.deepEqual(read(), [null, null]);
  assert.deepEqual([b.state('drv').a.direction, b.state('drv').b.direction], ['coast', 'reverse']);
  b.set('D3', 1);
  assert.deepEqual(read(), [1, 0]);
  b.set('D2', 0);
  assert.deepEqual(read(), [0, 1]);
  assert.equal(b.state('m').drive, 'reverse');
  b.set('D2', 1);
  for (let i = 0; i < 50; i++) { b.set('D3', 1); b.advance(500); b.set('D3', 0); b.advance(1500); }
  b.set('D3', 1);
  assert.deepEqual(b.state('drv').a, { direction: 'forward', dutyPct: 25, frequencyHz: 500 });
});

test('L293DD DIR/PWM: enable controls independent complementary outputs', async () => {
  const b = await world([
    { id: 'shield', type: 'h-bridge', chip: 'l293dd-dir-pwm', pins: {
      dira: 'D3', dirb: 'D4', pwma: 'D1', pwmb: 'D2',
      out1: 'net:a1', out2: 'net:a2', out3: 'net:b1', out4: 'net:b2',
    } },
    motor({ pins: { m1: 'net:a1', m2: 'net:a2' } }),
    motor({ id: 'n', pins: { m1: 'net:b1', m2: 'net:b2' } }),
  ]);
  b.set('D3', 1); b.set('D4', 0);
  b.set('D1', 1); b.set('D2', 1); b.advance(500_000);
  assert.ok(b.state('m').rpm > 0 && b.state('n').rpm < 0);
  b.set('D1', 0); b.set('D4', 1);
  assert.equal(b.state('m').drive, 'coast');
  assert.equal(b.state('n').drive, 'forward');
});

test('74HC595 Q0..7 follow latch and OE, leaving shift, MR and Q7S independent', async () => {
  const parallel = Array.from({ length: 8 }, (_, i) => ['q' + i, 'net:q' + i]);
  const b = await world([
    { id: 'latch', type: '74hc595', pins: {
      ds: 'D8', shcp: 'D4', stcp: 'D12', oe: 'D7', mr: 'D2', q7s: 'net:serial', ...Object.fromEntries(parallel),
    } },
    { id: 'bridge', type: 'h-bridge', chip: 'l293d', pins: {
      '1a': 'net:q2', '2a': 'net:q3', '12en': 'D11', '1y': 'net:plus', '2y': 'net:minus',
    } },
    motor({ pins: { m1: 'net:plus', m2: 'net:minus' } }),
  ]);
  const read = () => parallel.map(([, pin]) => b.port.level(pin));
  const rise = (pin) => {
    b.set(pin, 0); b.advance(1); b.set(pin, 1); b.advance(1);
  };
  const shift = (data) => {
    for (let bit = 7; bit >= 0; bit--) {
      b.set('D8', (data >> bit) & 1); rise('D4');
    }
  };
  b.set('D2', 1); b.set('D7', 0); b.set('D11', 1);
  shift(0x27);
  assert.deepEqual(read(), Array(8).fill(0));
  rise('D12');
  assert.deepEqual(read(), [1, 1, 1, 0, 0, 1, 0, 0]);
  assert.equal(b.state('m').drive, 'forward');
  shift(0xd8);
  assert.equal(b.port.level('net:serial'), 1);
  assert.equal(b.state('m').drive, 'forward');
  rise('D12');
  assert.equal(b.state('m').drive, 'reverse');
  b.set('D2', 0);
  assert.equal(b.port.level('net:serial'), 0);
  assert.equal(b.state('m').drive, 'reverse');
  b.set('D7', 1);
  assert.deepEqual(read(), Array(8).fill(null));
  b.set('D7', 0);
  assert.deepEqual(read(), [0, 0, 0, 1, 1, 0, 1, 1]);
  rise('D12');
  assert.equal(b.state('m').drive, 'brake');
});

test('h-bridge directory maps each chip parameter value to the chips it covers (chipsBy), and lists their union', async () => {
  const d = simDevices().find(({ type }) => type === 'h-bridge');
  assert.equal(d.chipsBy.param, 'chip');
  assert.deepEqual(d.chipsBy.values, {
    tb6612fng: ['TB6612FNG'], l298n: ['L298N', 'L298P'], drv8833: ['DRV8833'], ta6586: ['TA6586'], l293d: ['L293D'],
    'l9110s-hgsemi': ['L9110S'], 'l9110s-umw': ['L9110S'], drv8837: ['DRV8837'], a4950: ['A4950'], btn7960: ['BTN7960', 'BTS7960'],
    at8236: ['AT8236'], tc1508a: ['TC1508A', 'TC1508S'], mx1919: ['MX1919'], hg7881: ['HG7881', 'HG7881C'], l6201p: ['L6201', 'L6201PS'], eg2104: ['EG2104'],
    'discrete-hbridge-2ch': [], 'discrete-hbridge-en-2ch': [], 'l298p-dir-pwm': ['L298P'],
    'l293dd-dir-pwm': ['L293DD'],
  });
  assert.deepEqual(d.chips, ['TB6612FNG', 'L298N', 'L298P', 'DRV8833', 'TA6586', 'L293D', 'L9110S', 'DRV8837', 'A4950', 'BTN7960', 'BTS7960',
    'AT8236', 'TC1508A', 'TC1508S', 'MX1919', 'HG7881', 'HG7881C', 'L6201', 'L6201PS', 'EG2104', 'L293DD']);
  assert.deepEqual(Object.keys(d.chipsBy.values), Object.keys(d.variants.pins), 'every variant declares its chips');
  assert.deepEqual(d.variants.pins.btn7960, { channels: { a: ['rpwm', 'lpwm', 'r_en', 'l_en'] }, outputs: { a: ['mplus', 'mminus'] }, optional: { r_en: 1, l_en: 1 } });
  assert.deepEqual(d.params.tied, { default: {}, hint: d.params.tied.hint });
});
