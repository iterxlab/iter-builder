/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU 驱动 STEP/DIR 与 IN1..IN4。
 * [OUTPUT]: 步进驱动离线回归：uln2003-stepper 的磁场矢量和（单相、两相、三相、对边抵消）、八拍半步与四拍整步的位置和方向、
 *           Arduino Stepper 与 AccelStepper 的 IN1,IN3,IN2,IN4 接法、同一时刻的端口写入只算一次、180° 反向计 unmodeled、断电保留位置；
 *           stepper-driver 新芯片（TMC2208/TMC2209 独立 STEP/DIR、TB67S109、TB6560、TB6600、A3967、LV8729）的细分表、使能极性与片内上下拉。
 * [POS]: test/sim 中无需工具链的步进模型行为测试；依据见 src/sim/devices/output/uln2003.mjs 与 stepper.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { coilAngle } from '../../src/sim/devices/output/uln2003.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(devices) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in'], resolve: (n) => n,
    hw: { nowUs: () => t, input() {}, boot() {}, halt() {}, idleTo() {} }, buses: {} });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  return { port, w, events, advance, state: (id) => w.report()[id].state };
}

const IN = ['A', 'B', 'C', 'D'];
async function uln(params = {}) {
  const b = await world([{ id: 'm', type: 'uln2003-stepper', pins: { in1: 'A', in2: 'B', in3: 'C', in4: 'D' }, ...params }]);
  /* 一拍：逐只 digitalWrite（各隔 4 µs），再保持 2 ms */
  const beat = (pattern, gapUs = 4) => { [...pattern].forEach((bit, i) => { b.port.driver(IN[i], Number(bit), null); b.advance(gapUs); }); b.advance(2000); };
  return { ...b, beat, s: () => b.state('m') };
}

test('the stator field is the vector sum of the energized phases', () => {
  assert.equal(coilAngle([1, 0, 0, 0]), 0);
  assert.equal(coilAngle([1, 1, 0, 0]), 1);
  assert.equal(coilAngle([0, 1, 0, 0]), 2);
  assert.equal(coilAngle([1, 0, 0, 1]), 7);
  assert.equal(coilAngle([1, 1, 0, 1]), 0, 'three phases: the opposite pair cancels, leaving phase 1');
  assert.equal(coilAngle([1, 0, 1, 0]), null, 'opposite phases cancel: no holding torque');
  assert.equal(coilAngle([1, 1, 1, 1]), null);
  assert.equal(coilAngle([0, 0, 0, 0]), null);
  const entry = describeDevices().find((d) => d.type === 'uln2003-stepper');
  assert.deepEqual(entry.pins, ['in1', 'in2', 'in3', 'in4']);
  assert.deepEqual(entry.chips, ['ULN2003', 'ULN2003A']);
  assert.deepEqual([entry.params.halfStepsPerRev.default, entry.params.pullInHz.default, entry.params.pullOutHz.default], [4096, 600, 1000]);
});

test('the eight-beat sequence held 2 ms a beat (slower than the 600 Hz pull-in) is followed beat by beat; the reverse order goes back', async () => {
  const m = await uln();
  const half = ['1000', '1100', '0100', '0110', '0010', '0011', '0001', '1001'];
  m.beat(half[0]);
  assert.deepEqual([m.s().position, m.s().energized, m.s().uncertain], [0, true, false], 'the first followed field is the reference');
  for (let k = 1; k <= 16; k++) m.beat(half[k % 8]);
  assert.deepEqual([m.s().position, m.s().steps, m.s().direction], [16, 16, 'forward']);
  assert.equal(m.s().degrees, +(16 * 360 / 4096).toFixed(4));
  for (let k = 15; k >= 10; k--) m.beat(half[k % 8]);
  assert.deepEqual([m.s().position, m.s().direction, m.s().unmodeled], [10, 'reverse', 0]);
});

test('Arduino Stepper wired IN1,IN3,IN2,IN4: the per-pin intermediate patterns lie on the path, so the rotor result does not depend on them', async () => {
  const m = await uln();
  // Stepper.h four-wire steps write motor_pin_1..4 = 1010, 0110, 0101, 1001; with motor pins (IN1, IN3, IN2, IN4)
  // that is IN1+IN2, IN2+IN3, IN3+IN4, IN4+IN1 in IN order, each written one pin at a time, 4 µs apart.
  const lib = ['1010', '0110', '0101', '1001'];
  const order = [0, 2, 1, 3];
  const beat = (bits) => { order.forEach((inIndex, i) => { m.port.driver(IN[inIndex], Number(bits[i]), null); m.advance(4); }); m.advance(2000); };
  beat(lib[0]);
  for (let k = 1; k <= 8; k++) beat(lib[k % 4]);
  assert.deepEqual([m.s().position, m.s().steps, m.s().unmodeled, m.s().uncertain], [16, 16, 0, false]);
  for (let k = 7; k >= 4; k--) beat(lib[k % 4]);
  assert.equal(m.s().position, 8);
});

test('beats faster than the pull-in rate from standstill are not guaranteed; after a slow start the pull-out rate carries the run', async () => {
  const half = ['1000', '1100', '0100', '0110', '0010', '0011', '0001', '1001'];
  const fast = await uln();
  fast.beat(half[0]);
  for (let k = 1; k <= 12; k++) { [...half[k % 8]].forEach((bit, i) => fast.port.driver(IN[i], Number(bit), null)); fast.advance(1200); }
  fast.advance(5000);
  assert.deepEqual([fast.s().position, fast.s().uncertain, fast.s().unmodeled], [null, true, 1], '833 beats/s from standstill exceeds the 600 Hz pull-in guarantee');
  const ramp = await uln();
  ramp.beat(half[0]); ramp.beat(half[1]);
  for (let k = 2; k <= 12; k++) { [...half[k % 8]].forEach((bit, i) => ramp.port.driver(IN[i], Number(bit), null)); ramp.advance(1200); }
  ramp.advance(5000);
  assert.deepEqual([ramp.s().position, ramp.s().uncertain, ramp.s().unmodeled], [12, false, 0], 'running: 1.2 ms beats are within the 1000 Hz pull-out rate');
});

test('a last pattern cut off by releasing the coils leaves a position range, unmodeled with its hold time; a followed field resolves it', async () => {
  const m = await uln();
  m.beat('1000'); m.beat('1100'); m.beat('0100');
  m.port.driver('C', 1, null); m.advance(4);           // 0110: written …
  for (const pin of IN) { m.port.driver(pin, 0, null); m.advance(4); } // … and released at once
  m.advance(5000);
  assert.deepEqual([m.s().position, m.s().positionRange, m.s().uncertain, m.s().unmodeled], [null, [2, 4], true, 1], 'the rotor rests between IN2 (followed) and the IN2+IN3 and IN3 patterns the release passed through');
  const event = m.events.find((e) => e.kind === 'unmodeled');
  assert.deepEqual(event.data.positionRange, [2, 4]);
  assert.ok(event.data.holdsUs.every((us) => us < 1667), JSON.stringify(event.data));
  m.beat('0110');
  assert.deepEqual([m.s().position, m.s().uncertain], [3, false], 'held 2 ms: the rotor is at IN2+IN3 whichever side it rested on');
  // Released one pin at a time from IN2+IN3: the release passes through IN3 alone for 4 µs. The datasheet says nothing about a
  // 4 µs pattern, so the rotor is somewhere between the followed IN2+IN3 and IN3: a one-beat range, not a claimed move or non-move.
  m.beat('0000');
  assert.deepEqual([m.s().energized, m.s().position, m.s().positionRange, m.s().coils, m.s().unmodeled], [false, null, [3, 4], '0000', 2]);
  m.beat('0110');
  m.port.drivers([...'0000'].map((bit, i) => [IN[i], Number(bit), null])); m.advance(5000);
  assert.deepEqual([m.s().position, m.s().unmodeled], [3, 2], 'released in one port write after a followed beat: no intermediate pattern, no doubt');
  m.port.drivers([...'1010'].map((bit, i) => [IN[i], Number(bit), null])); m.advance(5000);
  assert.deepEqual([m.s().energized, m.s().position], [false, 3], 'opposite phases (written at once): no torque, no move');
});

test('a field reversed by 180 degrees leaves both directions possible; power loss keeps the position', async () => {
  const m = await uln({ halfStepsPerRev: 4076 });
  m.beat('1100');
  m.port.drivers([...'0011'].map((bit, i) => [IN[i], Number(bit), null])); m.advance(5000);
  assert.deepEqual([m.s().position, m.s().positionRange, m.s().unmodeled], [null, [-4, 4], 1]);
  const p = await uln({ halfStepsPerRev: 4076 });
  p.beat('1000'); p.beat('1100'); p.beat('0100'); p.beat('0110');
  p.w.send({ device: 'm', power: false }); p.w.pump();
  assert.deepEqual([p.s().position, p.s().energized], [3, false]);
  p.w.send({ device: 'm', power: true }); p.w.pump(); p.advance(5000);
  assert.deepEqual([p.s().position, p.s().uncertain], [3, false], 'powered again on the same field: the rotor did not move');
  assert.equal(p.s().degrees, +(3 * 360 / 4076).toFixed(4));
});

async function driver(chip, pins) {
  const b = await world([{ id: 'm', type: 'stepper-driver', chip, pins: { step: 'S', dir: 'R', ...pins } }]);
  const step = (n) => { for (let i = 0; i < n; i++) { b.port.driver('S', 1, null); b.advance(50); b.port.driver('S', 0, null); b.advance(50); } };
  b.port.driver('S', 0, null); b.port.driver('R', 0, null);
  return { ...b, step, s: () => b.state('m'), pin: (name, level) => b.port.driver(name, level, null) };
}

test('TMC2208 and TMC2209 standalone STEP/DIR: their own MS2,MS1 tables, floating 1/8, ENN high off, DIR low counts up', async () => {
  const t8 = await driver('tmc2208', { en: 'E', ms1: 'A', ms2: 'B' });
  assert.equal(t8.s().microsteps, 8, 'MS1/MS2 pull-downs: 1/8');
  t8.pin('A', 1); assert.equal(t8.s().microsteps, 2);
  t8.pin('A', 0); t8.pin('B', 1); assert.equal(t8.s().microsteps, 4);
  t8.pin('A', 1); assert.equal(t8.s().microsteps, 16);
  t8.step(3);
  assert.deepEqual([t8.s().position, t8.s().direction], [3, 'forward'], 'DIR low increases the microstep counter');
  t8.pin('E', 1); t8.step(2);
  assert.deepEqual([t8.s().steps, t8.s().enabled], [3, false]);
  const t9 = await driver('tmc2209', { ms1: 'A', ms2: 'B', sleep: 'Y' });
  t9.pin('A', 1); assert.equal(t9.s().microsteps, 32, 'MS1 alone is 1/32 on the TMC2209 (1/2 on the TMC2208)');
  t9.pin('A', 0); t9.pin('B', 1); assert.equal(t9.s().microsteps, 64);
  t9.pin('Y', 1); t9.step(1);
  assert.deepEqual([t9.s().enabled, t9.s().steps], [false, 0], 'STDBY high is standby');
  const entry = describeDevices().find((d) => d.type === 'stepper-driver');
  for (const chip of ['A4988', 'HR4988', 'DRV8825', 'TMC2208', 'TMC2209', 'TMC2226', 'TB67S109AFTG', 'TB6560AHQ', 'ATD5833']) assert.ok(entry.chips.includes(chip), chip);
});

test('TB67S109: all-low DMODE is standby, ENABLE and RESET are active high; TB6560: M1/M2 table, CW on DIR low', async () => {
  const tb = await driver('tb67s109', { en: 'E', reset: 'X', ms1: 'A', ms2: 'B', ms3: 'C' });
  tb.pin('E', 1);
  assert.deepEqual([tb.s().standby, tb.s().enabled, tb.s().microsteps], [true, false, null], 'DMODE pull-downs: LLL standby');
  tb.step(1); assert.equal(tb.s().steps, 0);
  tb.pin('C', 1); assert.deepEqual([tb.s().microsteps, tb.s().enabled], [1, true], 'LLH full step');
  tb.pin('A', 1); assert.equal(tb.s().microsteps, 8, 'HLH 1/8');
  tb.pin('R', 1); tb.step(4); assert.deepEqual([tb.s().position, tb.s().direction], [4, 'forward'], 'CW/CCW high = CW');
  tb.pin('X', 1); assert.deepEqual([tb.s().position, tb.s().enabled], [0, false], 'RESET high returns to the initial angle');
  tb.pin('X', 0); tb.pin('E', 0); tb.step(1); assert.equal(tb.s().position, 0, 'ENABLE low: outputs off');
  const t6 = await driver('tb6560', { ms1: 'A', ms2: 'B' });
  assert.equal(t6.s().microsteps, 1);
  t6.pin('B', 1); assert.equal(t6.s().microsteps, 16, 'M2 high M1 low: 4W1-2 phase');
  t6.step(2); assert.deepEqual([t6.s().position, t6.s().direction], [2, 'forward'], 'CW/CCW low = CW');
});

test('A3967 (EasyDriver): MS1/MS2 are pulled up on the board, so an unwired board runs 1/8; ENABLE, SLEEP and RESET are active low', async () => {
  const bare = await driver('a3967', {});
  assert.deepEqual([bare.s().microsteps, bare.s().enabled], [8, true]);
  const d = await driver('a3967', { en: 'E', sleep: 'Y', reset: 'X', ms1: 'A', ms2: 'B' });
  for (const [ms1, ms2, microsteps] of [[0, 0, 1], [1, 0, 2], [0, 1, 4], [1, 1, 8]]) {
    d.pin('A', ms1); d.pin('B', ms2); assert.equal(d.s().microsteps, microsteps, `MS1 ${ms1} MS2 ${ms2}`);
  }
  d.pin('E', 0); d.pin('Y', 1); d.pin('X', 1); d.pin('R', 1); d.step(3);
  assert.deepEqual([d.s().position, d.s().direction, d.s().enabled], [3, 'forward', true]);
  d.pin('E', 1); d.step(1); assert.deepEqual([d.s().steps, d.s().enabled], [3, false], 'ENABLE high: outputs off');
  d.pin('E', 0); d.pin('Y', 0); d.step(1); assert.equal(d.s().steps, 3, 'SLEEP low');
  d.pin('Y', 1); d.pin('X', 0); assert.deepEqual([d.s().position, d.s().enabled], [0, false], 'RESET low: home state');
});

test('TB6600: M1..M3 table with standby at LLL and HHH, ENABLE active high, RESET active low, CW on CW/CCW low', async () => {
  const d = await driver('tb6600', { en: 'E', reset: 'X', ms1: 'A', ms2: 'B', ms3: 'C' });
  d.pin('E', 1); d.pin('X', 1);
  assert.deepEqual([d.s().standby, d.s().enabled], [true, false], 'M1..M3 pull-downs: LLL standby');
  for (const [levels, microsteps] of [['001', 1], ['010', 2], ['011', 2], ['100', 4], ['101', 8], ['110', 16]]) {
    [...levels].forEach((l, i) => d.pin('ABC'[i], Number(l)));
    assert.deepEqual([d.s().microsteps, d.s().standby, d.s().enabled], [microsteps, false, true], `M1 M2 M3 = ${levels}`);
  }
  d.step(2); assert.deepEqual([d.s().position, d.s().direction], [2, 'forward']);
  d.pin('C', 1); d.step(1); assert.deepEqual([d.s().standby, d.s().steps], [true, 2], 'HHH standby');
  d.pin('C', 0); d.pin('E', 0); d.step(1); assert.deepEqual([d.s().steps, d.s().enabled], [2, false], 'ENABLE low: outputs off');
  d.pin('E', 1); d.pin('X', 0); assert.deepEqual([d.s().position, d.s().enabled], [0, false], 'RESET low: initial mode');
});

test('LV8729 carrier: MD1..MD3 table up to 1/128; the pins no document confirms are named while they are used', async () => {
  const bare = await driver('lv8729', { ms1: 'A', ms2: 'B', ms3: 'C' });
  for (const [levels, microsteps] of [['000', 1], ['100', 2], ['010', 4], ['110', 8], ['001', 16], ['101', 32], ['011', 64], ['111', 128]]) {
    [...levels].forEach((l, i) => bare.pin('ABC'[i], Number(l)));
    assert.equal(bare.s().microsteps, microsteps, `MD1 MD2 MD3 = ${levels}`);
  }
  assert.match(bare.s().unverified, /^DIR/, 'dir is always wired');
  const d = await driver('lv8729', { en: 'E', sleep: 'Y', reset: 'X' });
  d.pin('E', 0); d.pin('Y', 1); d.pin('X', 1); d.pin('R', 1); d.step(2);
  assert.deepEqual([d.s().position, d.s().direction, d.s().enabled], [2, 'forward', true]);
  assert.match(d.s().unverified, /EN is modelled as low = outputs on/);
  d.pin('Y', 0); d.step(1); assert.equal(d.s().steps, 2, 'ST low: standby');
  d.pin('Y', 1); d.pin('X', 0); assert.equal(d.s().position, 0, 'RST low: initial position');
  const strapped = await world([{ id: 'm', type: 'stepper-driver', chip: 'lv8729', tied: { en: 0 }, pins: { step: 'S', dir: 'R' } }]);
  assert.match(strapped.state('m').unverified, /EN is modelled/);
  assert.equal((await driver('a4988', {})).s().unverified, null);
  const entry = describeDevices().find((e) => e.type === 'stepper-driver');
  for (const chip of ['A3967SLB', 'LV8729V', 'TB6600HG']) assert.ok(entry.chips.includes(chip), chip);
});

test('stepper-driver tied: jumpered MS and control pins replace the unwired default, with the same checks as h-bridge', async () => {
  const shield = await world([{ id: 'm', type: 'stepper-driver', chip: 'a4988', tied: { ms1: 1, ms2: 1, ms3: 1 }, pins: { step: 'S', dir: 'R' } }]);
  assert.equal(shield.state('m').microsteps, 16, 'MS1..MS3 jumpered high on a CNC shield: 1/16 without MCU pins');
  const off = await world([{ id: 'm', type: 'stepper-driver', chip: 'a4988', tied: { en: 1 }, pins: { step: 'S', dir: 'R' } }]);
  assert.equal(off.state('m').enabled, false, 'ENABLE strapped high: outputs off');
  const tb = await world([{ id: 'm', type: 'stepper-driver', chip: 'tb67s109', tied: { en: 1, ms3: 1 }, pins: { step: 'S', dir: 'R' } }]);
  assert.deepEqual([tb.state('m').standby, tb.state('m').microsteps, tb.state('m').enabled], [false, 1, true], 'DMODE2 strapped high overrides the pull-down standby');
  for (const [device, message] of [
    [{ chip: 'tmc2208', tied: { sleep: 1 } }, /not a control input of tmc2208/],
    [{ chip: 'tmc2208', tied: { ms3: 1 } }, /not a control input/],
    [{ chip: 'a4988', tied: { ms1: 'high' } }, /must be 0 or 1/],
    [{ chip: 'a4988', tied: [1] }, /must be an object/],
    [{ chip: 'a4988', tied: { ms1: 1 }, pins: { step: 'S', dir: 'R', ms1: 'A' } }, /both wired and tied/],
  ]) {
    await assert.rejects(world([{ id: 'm', type: 'stepper-driver', pins: { step: 'S', dir: 'R' }, ...device }]), { code: 'SIM_CIRCUIT_INVALID', message: message });
  }
  const entry = describeDevices().find((d) => d.type === 'stepper-driver');
  assert.deepEqual(entry.params.tied.default, {});
  assert.equal(entry.chipsBy.param, 'chip');
  assert.deepEqual(entry.chipsBy.values.a4988, ['A4988', 'HR4988']);
});

test('ATD5833: tri-state MS pins default to 16 microsteps; driven combinations follow its table', async () => {
  const a = await driver('atd5833', { ms1: 'A', ms2: 'B', en: 'E' });
  assert.equal(a.s().microsteps, 16, 'both floating');
  a.pin('A', 0); a.pin('B', 0); assert.equal(a.s().microsteps, 1);
  a.pin('A', 1); assert.equal(a.s().microsteps, 2);
  a.pin('B', 1); assert.equal(a.s().microsteps, 16);
  a.port.driver('A', null, null); assert.equal(a.s().microsteps, 4, 'MS1 floating, MS2 high');
  a.port.driver('E', null, null); a.step(1); assert.equal(a.s().steps, 1, 'EN floating = enabled');
});
