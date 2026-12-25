/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、设备世界、low-side-switch 与 dc-motor 模型；手动时钟，不需要固件与工具链。
 * [OUTPUT]: 低侧开关驱动直流电机的离线回归：栅极高导通 / 低关断（drain 0 / 高阻）、电机一端 tied 在电源上时导通为 forward、关断为 coast，
 *           反接为 reverse；gatePull down 时主控不驱动即关断，none 时如实报不确定；栅极 PWM 的占空比与频率；有续流二极管时关断钳位（brake）、
 *           稳态转速 = 占空比 × 空载转速，没有时关断滑行、转速按两段一阶响应加权；
 *           dc-motor 每端“接线或 tied 二选一”的校验与 gatePull 必填；目录里两项能力的合同（宿主据此判定低边开关能力）。
 * [POS]: test/sim 的低侧开关证据，npm test 必跑。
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
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: () => {} });
  return {
    port, w,
    state: (id) => w.report()[id].state,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    set: (pin, level) => port.driver(pin, level, null),
  };
}

const sw = (extra = {}) => ({ id: 'Q1', type: 'low-side-switch', gatePull: 'down', freewheel: 'none', pins: { gate: 'D5', drain: 'net:Q1.D' }, ...extra });
const motor = (extra = {}) => ({ id: 'M1', type: 'dc-motor', tied: { m1: 1 }, pins: { m2: 'net:Q1.D' }, noLoadRpm: 200, tauMs: 100, ...extra });
const near = (actual, expected, tolerance, what) => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} vs ${expected} ± ${tolerance}`);

test('low-side-switch: gate high pulls the drain to ground, gate low leaves it high impedance; the tied motor runs forward then coasts', async () => {
  const b = await world([sw(), motor()]);
  b.set('D5', 0);
  assert.equal(b.port.level('net:Q1.D'), null, 'off: drain high impedance');
  assert.equal(b.state('Q1').conducting, false);
  assert.equal(b.state('M1').drive, 'coast');
  b.set('D5', 1);
  assert.equal(b.port.level('net:Q1.D'), 0, 'on: drain at ground');
  assert.equal(b.state('Q1').conducting, true);
  assert.equal(b.state('Q1').dutyPct, 100);
  b.advance(1_000_000);
  assert.equal(b.state('M1').drive, 'forward', 'supply end high, drain end low');
  near(b.state('M1').rpm, 200, 0.05, 'steady speed');
  b.set('D5', 0);
  assert.equal(b.state('M1').drive, 'coast', 'switch off: no current path');
  b.advance(1_000_000);
  assert.ok(b.state('M1').rpm < 200 * 0.05, 'coasting down');
});

test('low-side-switch: the motor wired the other way round (M- on the supply) turns in reverse', async () => {
  const b = await world([sw(), motor({ tied: { m2: 1 }, pins: { m1: 'net:Q1.D' } })]);
  b.set('D5', 1);
  b.advance(1_000_000);
  assert.equal(b.state('M1').drive, 'reverse');
  near(b.state('M1').rpm, -200, 0.05, 'reverse steady');
});

test('low-side-switch: with a gate pull-down an undriven MCU pin keeps the switch off; without one the state is undetermined', async () => {
  const pulled = await world([sw(), motor()]);
  pulled.set('D5', null);
  assert.equal(pulled.state('Q1').conducting, false, 'pull-down holds the gate low');
  assert.equal(pulled.port.level('net:Q1.D'), null);
  pulled.set('D5', 1);
  assert.equal(pulled.state('Q1').conducting, true, 'the MCU output overrides the pull-down');

  const floating = await world([sw({ gatePull: 'none' }), motor()]);
  floating.set('D5', null);
  assert.equal(floating.state('Q1').conducting, null, 'floating gate: not guessed as off');
  assert.equal(floating.state('Q1').dutyPct, null);
  assert.equal(floating.port.level('net:Q1.D'), null, 'drain not driven');
  floating.set('D5', 1);
  assert.equal(floating.state('Q1').conducting, true);
});

/* 1 kHz、40 % 的栅极 PWM：续流二极管让电机电流连续，平均电压 = 0.4 × 电源 → 稳态 0.4 × 空载转速；
   没有二极管时关断段滑行（coastTauMs 240 > tauMs 100），稳态是两段一阶响应的加权：ω = ω0·(D/τd)/(D/τd + (1−D)/τc) */
async function pwmRun(freewheel) {
  const b = await world([sw({ freewheel }), motor({ coastTauMs: 240 })]);
  const periodUs = 1000; const highUs = 400;
  for (let i = 0; i < 3000; i++) { b.set('D5', 1); b.advance(highUs); b.set('D5', 0); b.advance(periodUs - highUs); }
  return b;
}

test('low-side-switch: gate PWM is measured on the switch; with a freewheel diode the motor averages to the duty fraction', async () => {
  const b = await pwmRun('diode');
  const s = b.state('Q1');
  near(s.dutyPct, 40, 0.01, 'switch duty');
  near(s.frequencyHz, 1000, 0.01, 'switch frequency');
  near(b.state('M1').rpm, 200 * 0.4, 1, '40 % duty → 40 % of no-load speed');
  near(b.state('M1').dutyPct, 40, 0.01, 'motor driving fraction');
});

test('low-side-switch: without a freewheel diode the off phases coast, so the speed is the weighted first-order average', async () => {
  const b = await pwmRun('none');
  const d = 0.4; const expected = 200 * (d / 100) / (d / 100 + (1 - d) / 240);
  near(b.state('M1').rpm, expected, 1, 'coast-weighted speed');
});

test('low-side-switch: with a freewheel diode the off state clamps the motor (brake), without one it coasts', async () => {
  const diode = await world([sw({ freewheel: 'diode' }), motor()]);
  diode.set('D5', 0);
  assert.equal(diode.port.level('net:Q1.D'), 1, 'current path through the diode');
  assert.equal(diode.state('M1').drive, 'brake');
  const none = await world([sw(), motor()]);
  none.set('D5', 0);
  assert.equal(none.state('M1').drive, 'coast');
});

test('low-side-switch: power off releases the drain', async () => {
  const b = await world([sw(), motor()]);
  b.set('D5', 1);
  b.w.send({ device: 'Q1', power: false }); b.w.pump();
  assert.equal(b.state('Q1').conducting, false);
  assert.equal(b.port.level('net:Q1.D'), null);
});

test('dc-motor tied terminals and low-side-switch params are checked before anything runs', async () => {
  const bad = [
    [[motor({ tied: { m1: 1 }, pins: { m1: 'D5', m2: 'D6' } })], /both wired and tied/],
    [[motor({ tied: {}, pins: { m2: 'D6' } })], /m1 is neither wired nor tied/],
    [[motor({ tied: { m1: 1, m2: 0 }, pins: {} })], /both terminals are tied/],
    [[motor({ tied: { en: 1 } })], /not a control input of dc-motor/],
    [[motor({ tied: { m1: 'vcc' } })], /must be 0 or 1/],
    [[sw({ gatePull: undefined })], /gatePull" is required/],
    [[sw({ gatePull: 'up' })], /gatePull/],
    [[sw({ freewheel: undefined })], /freewheel" is required/],
    [[sw({ pins: { gate: 'D5' } })], /pin "drain" is not wired/],
  ];
  for (const [devices, message] of bad) {
    await assert.rejects(world(devices), (e) => e.code === 'SIM_CIRCUIT_INVALID' && message.test(e.message), JSON.stringify(devices));
  }
  /* 原有接法不变：两端都接 MCU 脚 */
  const b = await world([{ id: 'M', type: 'dc-motor', pins: { m1: 'D5', m2: 'D6' } }]);
  b.set('D5', 1); b.set('D6', 0);
  assert.equal(b.state('M').drive, 'forward');
});

test('directory: low-side-switch has gate/drain, gatePull and freewheel; dc-motor takes m1/m2 as optional pins and a tied parameter', () => {
  const devices = simDevices();
  const ls = devices.find(({ type }) => type === 'low-side-switch');
  assert.deepEqual(ls.pins, ['gate', 'drain']);
  assert.deepEqual(ls.params.gatePull, { required: true, hint: 'down | none' });
  assert.deepEqual(ls.params.freewheel, { required: true, hint: 'diode | none' });
  const m = devices.find(({ type }) => type === 'dc-motor');
  assert.deepEqual(m.pins, []);
  assert.deepEqual(m.optionalPins, ['m1', 'm2', 'encA', 'encB']);
  assert.deepEqual(m.params.tied, { default: {}, hint: m.params.tied.hint });
});
