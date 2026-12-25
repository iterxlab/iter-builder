/**
 * [INPUT]: 依赖 output-harness 的手动时钟台架，linear-actuator 与 h-bridge 模型。
 * [OUTPUT]: 直线推杆的离线回归：方向、速度、两端停住、断电保持、PWM 调速、电位器电压、事件与错误参数。
 * [POS]: test/sim 的 linear-actuator 证据；期望值来自 Actuonix《Miniature Linear Motion Series · P16》数据手册（Copyright 2016）：
 *        第 1 页规格表（空载速度 46 / 18 / 4.8 mm/s，行程 50–200 mm，断电保持位置）；第 2 页 Option S（到末端切断电机电源，反向仍可退回）与
 *        Option P（电机两脚正接伸出、反接缩回，滑动端电压随位置在两参考端之间线性变化）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bench, INVALID, near } from './output-harness.mjs';

/* P16-50，22:1 */
const P16 = { id: 'x', type: 'linear-actuator', strokeMm: 50, speedMmPerS: 46, pins: { m1: 'D5', m2: 'D6', pot: 'A0' } };

test('linear-actuator: + on m1 extends at the no-load speed, reversed polarity retracts', async () => {
  const b = await bench([P16]);
  assert.deepEqual([b.state('x').direction, b.state('x').positionMm, b.state('x').atMinLimit], ['stopped', 0, true]);
  b.set({ D6: 0, D5: 1 }); b.advance(500_000);
  let s = b.state('x');
  near(s.positionMm, 23, 1e-3); near(s.positionPct, 46, 1e-3);
  assert.deepEqual([s.direction, s.speedMmPerS, s.atMinLimit, s.atMaxLimit], ['extending', 46, false, false]);
  b.set({ D5: 0, D6: 1 }); b.advance(250_000);
  s = b.state('x');
  near(s.positionMm, 11.5, 1e-3);
  assert.deepEqual([s.direction, s.speedMmPerS], ['retracting', -46]);
});

test('linear-actuator: the end-of-stroke switches cut the motor, and the opposite polarity still drives it back', async () => {
  const b = await bench([P16]);
  b.set({ D6: 0, D5: 1 }); b.advance(3_000_000);
  let s = b.state('x');
  assert.deepEqual([s.positionMm, s.atMaxLimit, s.direction, s.speedMmPerS], [50, true, 'stopped', 0]);
  b.set({ D5: 0, D6: 1 }); b.advance(500_000);
  s = b.state('x');
  near(s.positionMm, 27, 1e-3);
  assert.equal(s.atMaxLimit, false);
  b.advance(3_000_000);
  assert.deepEqual([b.state('x').positionMm, b.state('x').atMinLimit], [0, true]);
});

test('linear-actuator: without drive or power the rod holds its position', async () => {
  const b = await bench([{ ...P16, initialMm: 20 }]);
  for (const [m1, m2] of [[null, null], [0, 0], [1, 1], [1, null]]) {
    b.set({ D5: m1, D6: m2 }); b.advance(1_000_000);
    assert.deepEqual([b.state('x').positionMm, b.state('x').direction], [20, 'stopped'], `${m1} ${m2}`);
  }
  b.set({ D5: 1, D6: 0 }); b.advance(100_000);
  b.send({ device: 'x', power: false }); b.advance(1_000_000);
  near(b.state('x').positionMm, 24.6, 1e-3);
  b.send({ device: 'x', power: true }); b.advance(100_000);
  near(b.state('x').positionMm, 29.2, 1e-3);
});

test('linear-actuator: PWM through an H bridge moves at the duty share of the speed', async () => {
  const b = await bench([
    { id: 'drv', type: 'h-bridge', chip: 'tc1508a', pins: { in1: 'D7', in2: 'D8', out1: 'net:a', out2: 'net:b' } },
    { ...P16, pins: { m1: 'net:a', m2: 'net:b' } },
  ]);
  b.set({ D8: 0 }); b.pwm('D7', 250, 1000, 1000);
  const s = b.state('x');
  near(s.positionMm, 46 * 0.25, 0.05);
  near(s.speedMmPerS, 46 * 0.25, 0.05);
  assert.equal(s.direction, 'extending');
});

test('linear-actuator: the potentiometer wiper is linear between the references and follows the motion', async () => {
  const b = await bench([{ ...P16, potVref: 3.3 }]);
  assert.equal(b.volts('A0'), 0);
  b.set({ D6: 0, D5: 1 }); b.advance(500_000);
  near(b.volts('A0'), 3.3 * 0.46, 3.3 * 0.02, 'half a second in');
  b.advance(1_000_000);
  near(b.volts('A0'), 3.3, 1e-9);
});

test('linear-actuator: movement is published, and a start position beyond the stroke is refused', async () => {
  const b = await bench([P16]);
  b.set({ D6: 0, D5: 1 }); b.advance(2_000_000);
  const events = b.events.filter((e) => e.kind === 'linear-actuator').map((e) => e.data);
  assert.ok(events.length > 10);
  assert.deepEqual([events.at(-1).atMaxLimit, events.at(-1).direction], [true, 'stopped']);
  await assert.rejects(bench([{ ...P16, initialMm: 60 }]), INVALID(/initialMm/));
});
