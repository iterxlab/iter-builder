/**
 * [INPUT]: 依赖 output-harness 的手动时钟台架与 pwm-fan 模型。
 * [OUTPUT]: 四线 PWM 风扇的离线回归：占空比到转速、无信号满速、最低占空比、测速脉冲、频率越界、断电。
 * [POS]: test/sim 的 pwm-fan 证据；期望值来自 Intel《4-Wire Pulse Width Modulation (PWM) Controlled Fans Specification》Rev 1.3（September 2005）：
 *        第 9 页 2.1.3（每转两个脉冲、集电极/漏极开路）、2.1.4（25 kHz，21–28 kHz；风扇内部上拉）；第 10 页 2.3.1（不反相，100 % = 最高转速）；
 *        第 14 页 3.3（转速百分比与占空比相差 ±10 % 以内，没有控制信号时满速）；第 16 页 Type C（低于最低占空比停转）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bench, near } from './output-harness.mjs';

const FAN = { id: 'f', type: 'pwm-fan', pins: { pwm: 'D9', fg: 'D2' }, maxRpm: 3000, minDutyPct: 20, tauMs: 20 };
const spin = async (duty, extra = {}) => { const b = await bench([{ ...FAN, ...extra }]); b.pwm('D9', 40 * duty, 40, 12_500); return b; };

test('pwm-fan: speed follows the duty cycle at 25 kHz, 100 % is full speed', async () => {
  for (const duty of [0.2, 0.5, 0.75, 1]) {
    const b = await spin(duty);
    const s = b.state('f');
    near(s.rpm, 3000 * duty, 3000 * 0.005, `${duty}`);
    near(s.duty, duty, 0.001);
    assert.deepEqual([s.running, s.spinningUp, s.unmodeled], [true, false, 0]);
  }
});

test('pwm-fan: without a control signal the internal pull-up runs the fan at full speed', async () => {
  const b = await bench([FAN]);
  b.advance(500_000);
  near(b.state('f').rpm, 3000, 1);
  assert.equal(b.state('f').duty, 1);
});

test('pwm-fan: below the minimum duty and at 0 % the fan stops; spinningUp says when the speed is still changing', async () => {
  const b = await spin(0.5, { tauMs: 200 });
  b.pwm('D9', 4, 40, 2500);
  assert.equal(b.state('f').spinningUp, true);
  b.pwm('D9', 4, 40, 60_000);
  assert.deepEqual([b.state('f').running, b.state('f').spinningUp], [false, false]);
  b.set({ D9: 0 }); b.advance(100_000);
  assert.deepEqual([b.state('f').duty, b.state('f').running], [0, false]);
});

test('pwm-fan: the tachometer gives two open-drain pulses per revolution', async () => {
  const b = await spin(0.5);
  b.port.wirePull('D2', 1);
  let falls = 0;
  b.port.onPin('D2', (level) => { if (level === 0) falls++; });
  b.pwm('D9', 20, 40, 25_000);
  near(falls, 2 * 1500 / 60, 1, '1500 rpm for one second');
  near(b.state('f').fgHz, 50, 0.5);
  const floating = await spin(1);
  floating.advance(20_000);
  const levels = new Set();
  floating.port.onPin('D2', (level) => levels.add(level));
  floating.advance(100_000);
  assert.deepEqual(levels, new Set([0, null]), 'the output never drives high by itself');
});

test('pwm-fan: a PWM frequency outside 21–28 kHz still sets the speed but is reported once', async () => {
  const b = await bench([FAN]);
  b.pwm('D9', 1000, 2000, 500);
  near(b.state('f').rpm, 1500, 30);
  const reports = b.events.filter((e) => e.kind === 'unmodeled');
  assert.equal(reports.length, 1);
  assert.match(reports[0].data.reason, /21\.\.28 kHz/);
  near(reports[0].data.frequencyHz, 500, 0.01);
  assert.equal(b.state('f').unmodeled, 1);
});

test('pwm-fan: slow on/off switching is followed as on and off, not averaged; activeLevel low inverts the input', async () => {
  const b = await bench([{ ...FAN, tauMs: 10 }]);
  b.pwm('D9', 500_000, 1_000_000, 4);
  assert.equal(b.state('f').running, false, 'end of an off phase');
  b.set({ D9: 1 }); b.advance(400_000);
  near(b.state('f').rpm, 3000, 1);
  const inverted = await spin(0.25, { activeLevel: 'low' });
  near(inverted.state('f').rpm, 2250, 15);
});

test('pwm-fan: events carry the state; power off stops the rotor and the tachometer', async () => {
  const b = await spin(1);
  const last = b.events.filter((e) => e.kind === 'fan').at(-1).data;
  assert.equal(last.running, true);
  b.send({ device: 'f', power: false });
  const s = b.state('f');
  assert.deepEqual([s.running, s.rpm, s.fgHz, b.out('D2')], [false, 0, 0, null]);
  b.send({ device: 'f', power: true }); b.advance(200_000);
  near(b.state('f').rpm, 3000, 5);
});
