/**
 * [INPUT]: 依赖 output-harness 的手动时钟台架、switch-actuator 与 simDevices 目录。
 * [OUTPUT]: 泵、电磁铁、阀、雾化片作为开关负载的离线回归：有效电平、浮空、断电、时长；雾化片被按超声频率直接驱动时计 unmodeled。
 * [POS]: test/sim 的 switch-actuator 新 kind 证据。这几类没有统一手册，模型只声明开关行为；
 *        雾化片的工作频率取自 Seeed Grove - Water Atomization v1.0 产品页规格表（105 ±5 kHz，驱动板 ETA1617 + NE555）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { simDevices } from '../../src/index.mjs';
import { bench, near } from './output-harness.mjs';

for (const kind of ['pump', 'solenoid', 'valve', 'atomizer']) {
  test(`switch-actuator ${kind}: works while powered and driven at the active level, for as long as the pin says`, async () => {
    const b = await bench([{ id: 'x', type: 'switch-actuator', kind, activeLevel: 'high', pins: { pin: 'D4' } }]);
    assert.equal(b.state('x').on, false, 'floating');
    b.set({ D4: 1 }); b.advance(250_000);
    assert.equal(b.state('x').on, true);
    b.set({ D4: 0 }); b.advance(100_000);
    assert.deepEqual([b.state('x').on, b.state('x').onCount, b.state('x').lastOnMs], [false, 1, 250]);
    b.set({ D4: 1 }); b.advance(50_000);
    b.send({ device: 'x', power: false });
    assert.deepEqual([b.state('x').on, b.state('x').totalOnMs], [false, 300]);
  });
}

test('switch-actuator atomizer: a pin toggling at the disc frequency is reported as unmodeled once per power cycle', async () => {
  const b = await bench([{ id: 'x', type: 'switch-actuator', kind: 'atomizer', activeLevel: 'high', pins: { pin: 'D4' } }]);
  const reports = () => b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data);
  b.pwm('D4', 1e6 / 105_000 / 2, 1e6 / 105_000, 50);
  assert.equal(b.state('x').unmodeled, 1);
  assert.equal(reports().length, 1);
  assert.match(reports()[0].reason, /disc frequency/);
  near(reports()[0].frequencyHz, 105_000, 1);
  b.send({ device: 'x', power: false }); b.send({ device: 'x', power: true });
  b.pwm('D4', 1e6 / 105_000 / 2, 1e6 / 105_000, 50);
  assert.equal(b.state('x').unmodeled, 2);
  const valve = await bench([{ id: 'x', type: 'switch-actuator', kind: 'valve', activeLevel: 'high', pins: { pin: 'D4' } }]);
  valve.pwm('D4', 5, 10, 50);
  assert.equal(valve.state('x').unmodeled, 0, 'only the atomizer works by frequency');
});

test('switch-actuator atomizer: slow on/off control of the driver board, down to repeated spray pulses, is accepted', async () => {
  const b = await bench([{ id: 'x', type: 'switch-actuator', kind: 'atomizer', activeLevel: 'low', pins: { pin: 'D4' } }]);
  b.set({ D4: 1 });
  b.pwm('D4', 80_000, 100_000, 10);
  near(b.state('x').totalOnMs, 200, 0.001);
  assert.equal(b.state('x').unmodeled, 0);
});

test('switch-actuator: the catalogue lists the four new kinds', () => {
  const { params } = simDevices().find(({ type }) => type === 'switch-actuator');
  assert.deepEqual(params.kind.hint.split(' | '), ['buzzer-active', 'relay', 'vibration', 'mosfet-load', 'fan', 'pump', 'solenoid', 'valve', 'atomizer']);
});
