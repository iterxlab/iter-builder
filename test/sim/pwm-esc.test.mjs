/**
 * [INPUT]: 依赖 output-harness 的手动时钟台架与 pwm-esc 模型。
 * [OUTPUT]: 无刷电调的离线回归：解锁、单双向油门、行程校准与其他协议明确报不支持、信号丢失、断电、错误参数。
 * [POS]: test/sim 的 pwm-esc 证据；期望值来自《BLHeli_S manual SiLabs》Rev 16.x：第 4 页（双向模式中位为零油门、以上正转、以下反转；普通 1000–2000 µs 油门端点），
 *        第 6 页（解锁顺序：检测到油门信号，油门为零后解锁；解锁时满油门进入行程校准；最大与最小相差须大于 140 µs，双向为 70 µs；
 *        Oneshot125 是普通脉宽的 1/8，Oneshot42 再除以 3，Multishot 5–25 µs，另有数字协议 DShot）。
 *        解锁保持时间、零油门死区与信号丢失的处置手册没有给值，用例只核对它们受参数控制。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bench, INVALID, near } from './output-harness.mjs';

const ESC = { id: 'e', type: 'pwm-esc', pins: { signal: 'D9' }, maxRpm: 10_000 };
const FRAME = 20_000;
const up = async (extra = {}) => bench([{ ...ESC, ...extra }]);
const send = (b, us, frames = 10) => { b.pwm('D9', us, FRAME, frames); return b.state('e'); };
const reasons = (b) => b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.reason);

test('pwm-esc: zero throttle arms it, then 1000–2000 µs maps to 0–100 %', async () => {
  const b = await up();
  assert.deepEqual([b.state('e').armed, b.state('e').rpm], [false, 0]);
  assert.equal(send(b, 1000).armed, true);
  for (const [us, throttle] of [[1250, 0.25], [1500, 0.5], [2000, 1], [2100, 1]]) {
    const s = send(b, us);
    near(s.pulseUs, us, 0.1); near(s.throttle, throttle, 0.001); near(s.rpm, throttle * 10_000, 10);
    assert.equal(s.direction, 'forward');
  }
  const s = send(b, 1000);
  assert.deepEqual([s.armed, s.throttle, s.rpm, s.direction], [true, 0, 0, 'stopped']);
});

test('pwm-esc: throttle before zero throttle does not turn the motor', async () => {
  const b = await up();
  const s = send(b, 1600, 50);
  assert.deepEqual([s.armed, s.throttle, s.rpm, s.direction], [false, 0, 0, 'stopped']);
  assert.equal(send(b, 1000, 2).armed, false, 'armingMs is not over');
  assert.equal(send(b, 1000, 10).armed, true);
  assert.equal(send(b, 1600).direction, 'forward');
  const direct = await up({ requireArming: false });
  near(send(direct, 1600).rpm, 6000, 10);
});

test('pwm-esc: bidirectional mode has zero at the centre, forward above and reverse below', async () => {
  const b = await up({ bidirectional: true });
  assert.equal(send(b, 1500).armed, true);
  let s = send(b, 1750);
  near(s.throttle, 0.5, 0.001);
  assert.equal(s.direction, 'forward');
  s = send(b, 1000);
  near(s.throttle, -1, 0.001); near(s.rpm, -10_000, 1);
  assert.equal(s.direction, 'reverse');
  assert.equal(send(b, 1500).direction, 'stopped');
});

test('pwm-esc: throttle calibration and the fast or digital protocols are reported, not imitated', async () => {
  const calibration = await up();
  send(calibration, 2000, 20);
  assert.equal(calibration.state('e').armed, false);
  assert.deepEqual(reasons(calibration), ['full throttle while arming starts throttle calibration, which is not modeled']);
  /* Oneshot125 中点 187.5 µs、Oneshot42 中点 62.5 µs、Multishot 中点 15 µs */
  for (const us of [187.5, 62.5, 15]) {
    const b = await up();
    b.pwm('D9', us, 1000, 100);
    const s = b.state('e');
    assert.deepEqual([s.armed, s.rpm, s.unmodeled], [false, 0, 1], `${us} µs`);
    assert.match(reasons(b)[0], /Oneshot125, Oneshot42, Multishot and DShot/);
  }
});

test('pwm-esc: losing the signal stops the motor, and it arms again from zero throttle', async () => {
  const b = await up();
  send(b, 1000); send(b, 1800);
  b.set({ D9: 0 }); b.advance(1_000_000);
  let s = b.state('e');
  assert.deepEqual([s.armed, s.throttle, s.rpm, s.direction], [false, 0, 0, 'stopped']);
  assert.equal(send(b, 1800).rpm, 0);
  send(b, 1000);
  assert.ok(send(b, 1800).rpm > 0);
  b.send({ device: 'e', power: false });
  s = b.state('e');
  assert.deepEqual([s.armed, s.rpm, s.pulseUs], [false, 0, 0]);
  b.send({ device: 'e', power: true });
  assert.equal(send(b, 1800).armed, false, 'a power cycle needs arming again');
});

test('pwm-esc: a wired direction pin is accepted but stated as undocumented; it does not change the rotation', async () => {
  const b = await bench([{ ...ESC, pins: { signal: 'D9', dir: 'D8' } }]);
  b.set({ D8: 1 }); send(b, 1000);
  assert.equal(send(b, 1500).direction, 'forward');
  b.set({ D8: 0 });
  const s = send(b, 1500);
  assert.equal(s.direction, 'forward');
  assert.match(s.unverified, /dir/);
  assert.equal(b.state('e').unmodeled, 1, 'the edge on dir is reported once');
  assert.equal((await up()).state('e').unverified, null);
});

test('pwm-esc: events follow the state; impossible throttle ranges are refused', async () => {
  const b = await up();
  send(b, 1000); send(b, 1500);
  const last = b.events.filter((e) => e.kind === 'pwm-esc').at(-1).data;
  assert.deepEqual([last.armed, last.direction], [true, 'forward']);
  await assert.rejects(up({ minUs: 1400, maxUs: 1540 }), INVALID(/140/));
  await up({ minUs: 1400, maxUs: 1541, deadbandUs: 10 });
  await assert.rejects(up({ bidirectional: true, neutralUs: 1010 }), INVALID(/neutralUs/));
});
