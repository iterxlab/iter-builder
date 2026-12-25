/**
 * [INPUT]: 依赖 output-harness 的手动时钟台架与 bldc-3pwm 模型。
 * [OUTPUT]: 三相半桥驱动（MS8313/DRV8313、IR2104、DRV8302、DRV8301）的离线回归：真值表、使能与悬空、六路与三路 PWM、电角度与转速、错误接线。
 * [POS]: test/sim 的 bldc-3pwm 证据。期望值来自
 *        瑞盟 MS8313 v1.0（2017.09.19）第 4 页（输入 80 kΩ 下拉）、第 7 页（EN = 0 高阻，EN = 1 随 IN；nRESET、nSLEEP 低关断）；TI DRV8313 SLVSBA5D 第 11 页 Table 1、第 14 页；
 *        IR2104 PD60046-O 第 1 页（HO 与 IN 同相，SD 关断两路）；
 *        TI DRV8302 SLES267C 第 13 页 Table 1（六路）与 Table 2（三路）；TI DRV8301 SLOS719F 第 15 页同两张表、第 22 页（三路模式由 SPI 寄存器选，默认六路）。
 *        电角度是 Clarke 变换的算术：A 相 0°，B 相 120°，C 相 240°；转速 = 电频率 × 60 / 极对数。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bench, INVALID, near } from './output-harness.mjs';

const IN = { in1: 'D3', in2: 'D5', in3: 'D6' };
const LOW = { in1l: 'D9', in2l: 'D10', in3l: 'D11' };
const TIED = { ms8313: { en: 1, nsleep: 1, nreset: 1 }, ir2104: { en: 1 }, drv8302: { en: 1 }, drv8301: { en: 1 } };
const make = (chip, pins = {}, extra = {}) => bench([{ id: 'b', type: 'bldc-3pwm', chip, pins: { ...IN, ...pins }, tied: TIED[chip], ...extra }]);
const reasons = (b) => b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.reason);
/* 三路左对齐 PWM，duties 是 0..1；low: true 时低边给互补信号 */
function pwm3(b, duties, count, { periodUs = 1000, low = false } = {}) {
  const pins = Object.values(IN); const lows = Object.values(LOW);
  const put = (i, level) => { if (low) b.set({ [lows[i]]: 0 }); b.set({ [pins[i]]: level }); if (low) b.set({ [lows[i]]: 1 - level }); };
  const falls = duties.map((d, i) => [Math.round(d * periodUs), i]).sort((x, y) => x[0] - y[0]);
  for (let n = 0; n < count; n++) {
    let at = 0;
    duties.forEach((d, i) => put(i, d > 0 ? 1 : 0));
    for (const [us, i] of falls) if (us > 0 && us < periodUs) { b.advance(us - at); at = us; put(i, 0); }
    b.advance(periodUs - at);
  }
}
/* 以电频率 hz 转 cycles 个 PWM 周期 */
function spin(b, hz, cycles, { periodUs = 500, sign = 1 } = {}) {
  for (let n = 0; n < cycles; n++) {
    const angle = sign * 2 * Math.PI * hz * n * periodUs * 1e-6;
    pwm3(b, [0, 1, 2].map((k) => 0.5 + 0.4 * Math.cos(angle - (2 * Math.PI * k) / 3)), 1, { periodUs });
  }
}

test('ms8313: steady levels give each phase vector its electrical angle', async () => {
  const b = await make('ms8313');
  for (const [levels, deg] of [[[1, 0, 0], 0], [[1, 1, 0], 60], [[0, 1, 0], 120], [[0, 1, 1], 180], [[0, 0, 1], 240], [[1, 0, 1], 300]]) {
    b.set({ D3: levels[0], D5: levels[1], D6: levels[2] }); b.advance(1000);
    const s = b.state('b');
    assert.deepEqual([s.enabled, s.dutyA, s.dutyB, s.dutyC], [true, ...levels]);
    near(s.electricalDeg, deg, 0.1); near(s.magnitude, 1, 0.001);
  }
  b.set({ D3: 1, D5: 1, D6: 1 }); b.advance(1000);
  assert.deepEqual([b.state('b').magnitude, b.state('b').electricalDeg], [0, null], 'equal phases make no field');
});

test('ms8313: PWM duties are measured per phase', async () => {
  const b = await make('ms8313');
  pwm3(b, [0.75, 0.5, 0.25], 20);
  const s = b.state('b');
  near(s.dutyA, 0.75, 0.002); near(s.dutyB, 0.5, 0.002); near(s.dutyC, 0.25, 0.002);
  near(s.electricalDeg, 30, 0.3);
  near(s.magnitude, (0.25 * 2 / Math.sqrt(3)) / (2 / 3), 0.005);
});

test('ms8313: a low or open enable, nSLEEP or nRESET turns the bridges off and is named', async () => {
  const b = await make('ms8313', { en: 'D8', nsleep: 'D7', nreset: 'D4' }, { tied: {} });
  b.set({ D3: 1, D5: 0, D6: 0 });
  assert.deepEqual([b.state('b').enabled, b.state('b').disabledBy], [false, 'en, nsleep, nreset'], 'inputs have pull-downs');
  b.set({ D8: 1, D7: 1, D4: 0 });
  assert.equal(b.state('b').disabledBy, 'nreset');
  b.set({ D4: 1 }); b.advance(1000);
  assert.deepEqual([b.state('b').enabled, b.state('b').disabledBy, b.state('b').dutyA], [true, null, 1]);
  b.set({ D8: 0 }); b.advance(1000);
  assert.deepEqual([b.state('b').dutyA, b.state('b').magnitude], [0, 0]);
  const open = await make('ms8313', {}, { tied: { en: 1, nsleep: 1 } });
  assert.equal(open.state('b').disabledBy, 'nreset', 'an unwired, untied pin reads low');
});

test('a rotating field gives rpm = electrical frequency × 60 / pole pairs, signed by the phase order', async () => {
  const b = await make('ms8313', {}, { polePairs: 7 });
  spin(b, 14, 800);
  near(b.state('b').rpm, 120, 1.5);
  assert.equal(b.state('b').direction, 'forward');
  spin(b, 14, 800, { sign: -1 });
  near(b.state('b').rpm, -120, 1.5);
  assert.equal(b.state('b').direction, 'reverse');
  pwm3(b, [0.6, 0.3, 0.3], 500, { periodUs: 500 });
  assert.deepEqual([b.state('b').rpm, b.state('b').direction], [0, 'stopped'], 'a fixed field holds the rotor');
  const events = b.events.filter((e) => e.kind === 'bldc-3pwm').map((e) => e.data);
  assert.ok(events.some((e) => e.direction === 'forward') && events.some((e) => e.direction === 'reverse'));
});

test('six-step commutation with plain levels is a rotating field, not a slow PWM', async () => {
  const b = await make('ms8313', {}, { polePairs: 7 });
  const steps = [[1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1], [1, 0, 1]];
  const run = (stepUs, count) => { for (let i = 0; i < count; i++) { const [x, y, z] = steps[i % 6]; b.set({ D3: x, D5: y, D6: z }); b.advance(stepUs); } };
  run(2000, 120);
  near(b.state('b').rpm, (1e6 / 12_000) * 60 / 7, 5, '12 ms per electrical turn');
  near(b.state('b').magnitude, 1, 0.001);
  assert.deepEqual(reasons(b), []);
  /* 一圈短于 2.5 ms 的整电平换相分不清是换相还是 PWM：说出来，不给假转速 */
  run(300, 1200);
  assert.equal(b.state('b').rpm, 0);
  assert.equal(reasons(b).length, 1);
  assert.match(reasons(b)[0], /commutation/);
});

test('ir2104: IN high turns the high side on, IN low the low side, SD low turns both off; SD must be wired or tied', async () => {
  const b = await make('ir2104', { en: 'D8' }, { tied: {} });
  b.set({ D8: 1, D3: 0, D5: 1, D6: 0 }); b.advance(1000);
  assert.deepEqual([b.state('b').dutyB, b.state('b').electricalDeg], [1, 120]);
  b.set({ D8: 0 }); b.advance(1000);
  assert.deepEqual([b.state('b').enabled, b.state('b').disabledBy, b.state('b').dutyB], [false, 'en', 0]);
  await assert.rejects(make('ir2104', {}, { tied: {} }), INVALID(/en/));
});

test('drv8302 with the INL pins wired follows the 6-PWM table: both low or both high leaves the phase open', async () => {
  const b = await make('drv8302', LOW);
  /* 六步换相：A 高边、B 低边、C 不驱动 */
  b.set({ D3: 1, D9: 0, D5: 0, D10: 1, D6: 0, D11: 0 }); b.advance(1000);
  let s = b.state('b');
  assert.deepEqual([s.dutyA, s.dutyB, s.dutyC], [1, 0, 0]);
  near(s.electricalDeg, 330, 0.1);
  b.set({ D9: 1 }); b.advance(1000);
  s = b.state('b');
  assert.deepEqual([s.dutyA, s.magnitude], [0, 0], 'INH = INL = 1 switches both off, no current path is left');
  const comp = await make('drv8302', LOW);
  pwm3(comp, [0.75, 0.25, 0.25], 20, { low: true });
  s = comp.state('b');
  near(s.dutyA, 0.75, 0.002); near(s.electricalDeg, 0, 0.3);
});

test('drv8302 without INL wiring is taken as strapped to 3-PWM; a partial set is refused', async () => {
  const b = await make('drv8302');
  b.set({ D3: 1, D5: 0, D6: 0 }); b.advance(1000);
  assert.equal(b.state('b').electricalDeg, 0);
  assert.equal(b.state('b').pwmInputs, 3);
  await assert.rejects(make('drv8302', { in1l: 'D9' }), INVALID(/in2l, in3l/));
});

test('drv8301 stays in 6-PWM mode without SPI, so INH alone cannot turn a motor and this is reported', async () => {
  const b = await make('drv8301');
  spin(b, 14, 400);
  const s = b.state('b');
  assert.deepEqual([s.pwmInputs, s.magnitude, s.rpm], [6, 0, 0]);
  assert.equal(reasons(b).length, 1);
  assert.match(reasons(b)[0], /SPI/);
  const six = await make('drv8301', LOW);
  pwm3(six, [0.25, 0.75, 0.25], 20, { low: true });
  near(six.state('b').electricalDeg, 120, 0.3);
  assert.deepEqual(reasons(six), []);
});

test('nFAULT is an open-drain output without a modeled fault; power off releases the bridges', async () => {
  const b = await make('ms8313', { nfault: 'D2' });
  b.port.wirePull('D2', 1);
  b.set({ D3: 1, D5: 0, D6: 0 }); b.advance(1000);
  assert.equal(b.out('D2'), 1);
  b.send({ device: 'b', power: false });
  assert.deepEqual([b.state('b').enabled, b.state('b').dutyA, b.state('b').magnitude], [false, 0, 0]);
  b.send({ device: 'b', power: true }); b.advance(1000);
  assert.equal(b.state('b').dutyA, 1);
});

test('pins the chip does not have, and a pin both wired and tied, are refused', async () => {
  await assert.rejects(make('ir2104', { nsleep: 'D7' }), INVALID(/nsleep/));
  await assert.rejects(make('ms8313', LOW), INVALID(/in1l/));
  await assert.rejects(make('ms8313', { en: 'D8' }), INVALID(/both wired and tied/));
  await assert.rejects(make('ir2104', {}, { tied: { nreset: 1 } }), INVALID(/nreset/));
});
