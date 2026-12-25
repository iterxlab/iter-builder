/**
 * [INPUT]: 依赖 output-harness 的手动时钟台架，dc-motor 与 h-bridge 模型。
 * [OUTPUT]: 电机编码器的离线回归：每转计数、A 相频率、90° 相位、方向、换向、停转、上拉式输出、断电与错误接线。
 * [POS]: test/sim 的 dc-motor 编码器证据；期望值来自 Pololu 25D Metal Gearmotors 数据手册 Rev 2.0（July 2026）：
 *        第 4 页 “48 counts per revolution (CPR) of the motor shaft when counting both edges of both channels … multiply the gear ratio by 48”；
 *        第 5 页 A、B 约差 90°、A 相频率 = 12 × 电机转频、47:1 的准确减速比 46.8512。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bench, INVALID, near } from './output-harness.mjs';

/* 47:1、输出轴 12 rpm：电机 562.2 rpm，A 相 112.4 Hz */
const POLOLU = { id: 'm', type: 'dc-motor', noLoadRpm: 12, gearRatio: 46.8512, encoderPpr: 12, tauMs: 1, pins: { m1: 'D5', m2: 'D6', encA: 'D2', encB: 'D3' } };
const CPR = 48 * 46.8512;

test('dc-motor encoder: one output revolution is gear ratio × 48 counts, on the pins and in the state', async () => {
  const b = await bench([POLOLU]);
  let edges = 0;
  for (const pin of ['D2', 'D3']) b.port.onPin(pin, () => { edges++; });
  b.set({ D6: 0, D5: 1 });
  b.advance(5_005_000);
  const s = b.state('m');
  near(s.revolutions, 1, 0.001, '12 rpm for 5 s after a 1 ms start');
  near(s.encoderCounts, s.revolutions * CPR, 1, 'counts follow the shaft');
  assert.equal(edges, s.encoderCounts, 'every count is one edge on A or B');
  near(s.encoderHz, 12 * (12 * 46.8512) / 60, 1e-6, 'A frequency = 12 × motor revolutions per second');
});

test('dc-motor encoder: A and B are square waves a quarter period apart; the order of the edges gives the direction', async () => {
  const b = await bench([POLOLU]);
  const seen = [];
  for (const pin of ['D2', 'D3']) b.port.onPin(pin, (level, us) => seen.push([pin, level, us]));
  b.set({ D6: 0, D5: 1 }); b.advance(1_000_000);
  const period = 1e6 / (12 * (12 * 46.8512) / 60);
  const steady = seen.slice(-9);
  for (let i = 1; i < steady.length; i++) near(steady[i][2] - steady[i - 1][2], period / 4, 0.01, 'quarter period');
  const order = (list) => { const i = list.findIndex(([pin, level]) => pin === 'D2' && level === 1); return list.slice(i, i + 4).map(([pin, level]) => `${pin}=${level}`).join(' '); };
  const forward = order(steady);
  seen.length = 0;
  b.set({ D5: 0, D6: 1 }); b.advance(1_000_000);
  const reverse = order(seen.slice(-9));
  assert.deepEqual([forward, reverse], ['D2=1 D3=1 D2=0 D3=0', 'D2=1 D3=0 D2=0 D3=1'], 'A leads forward, B leads in reverse');
});

test('dc-motor encoder: reversing under inertia counts up to the turning point and back', async () => {
  const b = await bench([{ ...POLOLU, tauMs: 200 }]);
  b.set({ D6: 0, D5: 1 }); b.advance(1_000_000);
  b.set({ D5: 0, D6: 1 }); b.advance(3_000_000);
  const s = b.state('m');
  assert.equal(s.direction, 'reverse');
  near(s.encoderCounts, s.revolutions * CPR, 1, 'no count is lost at the turning point');
  b.set({ D5: 1 }); b.advance(3_000_000);
  const still = b.state('m').encoderCounts;
  b.advance(2_000_000);
  assert.equal(b.state('m').encoderCounts, still, 'braked: no more edges');
});

test('dc-motor encoder: slow edges arrive at their own time, not at the next report tick', async () => {
  /* 10 rpm、单路每转 1 个脉冲：每 1.5 s 一条边沿，远大于 50 ms 的滴答；中途改一次驱动让规划起点错开滴答 */
  const b = await bench([{ ...POLOLU, noLoadRpm: 10, gearRatio: 1, encoderPpr: 1 }]);
  const seen = [];
  for (const pin of ['D2', 'D3']) b.port.onPin(pin, (_, us) => { seen.push(us); near(b.now(), us, 0.01, 'the pin moves when the edge is due'); });
  b.set({ D6: 0, D5: 1 }); b.advance(730_000);
  b.set({ D5: null }); b.set({ D5: 1 });
  b.advance(12_000_000);
  assert.equal(seen.length, 8);
  for (let i = 1; i < seen.length; i++) near(seen[i] - seen[i - 1], 1_500_000, 0.01);
});

test('dc-motor encoder: PWM through an H bridge keeps counts and shaft together', async () => {
  const b = await bench([
    { id: 'drv', type: 'h-bridge', chip: 'at8236', pins: { ain1: 'D7', ain2: 'D8', aout1: 'net:a', aout2: 'net:b' } },
    { ...POLOLU, tauMs: 50, coastTauMs: 50, pins: { m1: 'net:a', m2: 'net:b', encA: 'D2', encB: 'D3' } },
  ]);
  b.set({ D8: 0 });
  b.pwm('D7', 50, 100, 20_000);
  const s = b.state('m');
  near(s.rpm, 6, 0.1, '50 % duty');
  near(s.encoderCounts, s.revolutions * CPR, 1);
});

test('dc-motor encoder: on the output shaft the gear ratio does not multiply; pull-up outputs release instead of driving high', async () => {
  const b = await bench([{ ...POLOLU, encoderOnOutputShaft: true, encoderPullup: true, noLoadRpm: 60 }]);
  b.set({ D6: 0, D5: 1 }); b.advance(10_005_000);
  near(b.state('m').encoderCounts, 480, 1, '10 turns × 48');
  near(b.state('m').encoderHz, 12, 1e-6);
  b.edges('D2', 100_000, 1000);
  assert.ok([0, 1].includes(b.out('D2')));
  /* 别的器件把线拉低时，上拉式输出不与它顶牛 */
  b.port.drive('D2', 0, undefined, 'other');
  b.advance(200_000);
  assert.equal(b.out('D2'), 0);
});

test('dc-motor encoder: power off releases the outputs and keeps the count; wiring without encoderPpr is refused', async () => {
  const b = await bench([POLOLU]);
  b.set({ D6: 0, D5: 1 }); b.advance(1_000_000);
  const counts = b.state('m').encoderCounts;
  b.send({ device: 'm', power: false });
  assert.deepEqual([b.out('D2'), b.out('D3')], [null, null]);
  b.advance(1_000_000);
  assert.deepEqual([b.state('m').encoderCounts, b.state('m').encoderHz], [counts, 0]);
  b.send({ device: 'm', power: true });
  assert.ok([0, 1].includes(b.out('D2')) && [0, 1].includes(b.out('D3')));
  await assert.rejects(bench([{ ...POLOLU, encoderPpr: 0 }]), INVALID(/encoderPpr/));
  const plain = await bench([{ id: 'm', type: 'dc-motor', pins: { m1: 'D5', m2: 'D6' } }]);
  assert.deepEqual([plain.state('m').encoderCounts, plain.state('m').encoderHz], [null, null]);
});
