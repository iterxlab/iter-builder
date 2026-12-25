/**
 * [INPUT]: 依赖 output-harness 的手动时钟台架与 servo 模型。
 * [OUTPUT]: 连续旋转舵机的离线回归：停止区、两个方向、满速、圈数、停发脉冲与断电；位置模式不变。
 * [POS]: test/sim 的 servo mode: 'continuous' 证据；期望值来自 Feetech FS90R 产品规格书 V2.0：
 *        第 1 页 4-2 空载 110 RPM（4.8 V）/ 130 RPM（6 V）；第 2 页 5-3 脉宽 700～2300 µs、5-4 停止 1500（±45）µs、5-7 1500→700 CW、1500→2300 CCW。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bench, INVALID, near } from './output-harness.mjs';

const FS90R = { id: 's', type: 'servo', pins: { signal: 'D9' }, mode: 'continuous', minUs: 700, maxUs: 2300 };
const FRAME = 20_000;

test('servo continuous: 1500 ± 45 µs stops the shaft, just outside it turns', async () => {
  for (const [pulse, direction] of [[1455, 'stopped'], [1500, 'stopped'], [1545, 'stopped'], [1546, 'forward'], [1454, 'reverse']]) {
    const b = await bench([FS90R]);
    b.pwm('D9', pulse, FRAME, 10);
    assert.equal(b.state('s').direction, direction, `${pulse} µs`);
    assert.equal(b.state('s').rpm === 0, direction === 'stopped', `${pulse} µs`);
  }
});

test('servo continuous: the ends of the pulse range give the no-load speed, longer pulses count as forward (CCW)', async () => {
  for (const [pulse, rpm] of [[2300, 110], [700, -110], [2400, 110], [600, -110]]) {
    const b = await bench([FS90R]);
    b.pwm('D9', pulse, FRAME, 10);
    const s = b.state('s');
    near(s.rpm, rpm, 1e-9, `${pulse} µs at 4.8 V`);
    assert.equal(s.attached, true);
    assert.equal(s.angle, null, 'no position to report');
  }
  const six = await bench([{ ...FS90R, maxRpm: 130 }]);
  six.pwm('D9', 2300, FRAME, 10);
  near(six.state('s').rpm, 130, 1e-9, '6 V');
});

test('servo continuous: revolutions follow the speed, turning back subtracts, and no pulses means no motion', async () => {
  const b = await bench([FS90R]);
  b.pwm('D9', 2300, FRAME, 5);
  const start = b.state('s').revolutions;
  b.pwm('D9', 2300, FRAME, 3000);
  near(b.state('s').revolutions - start, 110, 1e-6, 'one minute at 110 rpm');
  b.pwm('D9', 700, FRAME, 1500);
  near(b.state('s').revolutions - start, 55, 0.2, 'half a minute back');
  b.advance(1_000_000);
  const stopped = b.state('s');
  assert.deepEqual([stopped.attached, stopped.rpm, stopped.direction], [false, 0, 'stopped']);
  b.advance(10_000_000);
  assert.equal(b.state('s').revolutions, stopped.revolutions);
});

test('servo continuous: speed changes reach the host as position events; power off stops the shaft', async () => {
  const b = await bench([FS90R]);
  b.pwm('D9', 2300, FRAME, 20);
  const last = b.events.filter((e) => e.kind === 'position').at(-1);
  assert.equal(last.data.direction, 'forward');
  near(last.data.rpm, 110, 1e-9);
  b.send({ device: 's', power: false });
  assert.deepEqual([b.state('s').rpm, b.state('s').direction], [0, 'stopped']);
});

test('servo: position mode still reports the angle and no rotation; a neutral zone outside the range is refused', async () => {
  const b = await bench([{ id: 's', type: 'servo', pins: { signal: 'D9' } }]);
  b.pwm('D9', 1472, FRAME, 10);
  const s = b.state('s');
  assert.deepEqual([s.angle, s.rpm, s.revolutions, s.direction], [90, null, null, null]);
  await assert.rejects(bench([{ ...FS90R, minUs: 1460 }]), INVALID(/neutralUs/));
  await assert.rejects(bench([{ ...FS90R, neutralUs: 2280 }]), INVALID(/neutralUs/));
});
