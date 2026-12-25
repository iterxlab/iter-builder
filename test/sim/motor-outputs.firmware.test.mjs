/**
 * [INPUT]: 公开的 simulate 接口与 motor_outputs 草图，不用外部库。
 * [OUTPUT]: UNO / ESP32-C3 真实固件证据：pwm-fan、pwm-esc、linear-actuator、dc-motor 编码器与 bldc-3pwm 收到固件的输出，固件读到它们的反馈。
 * [POS]: 端到端回归；ITERB_E2E=1 才跑。期望值由草图的时序与各器件参数手算：
 *        风扇占空比 1/2 × 3000 rpm × 每转 2 个脉冲 = 50 Hz，半秒 50 次电平变化；电机 120 rpm × 10 线 = A 相 20 Hz，半秒 20 次；
 *        六步换相每步 2 ms，电频率 1 / 12 ms，除以 7 对极是 714 rpm。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/motor_outputs/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const near = (actual, expected, tolerance, what) => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} vs ${expected} ± ${tolerance}`);

const BOARDS = [
  ['UNO', 'arduino:avr:uno', { fan: 'D3', tach: 'D2', esc: 'D4', m1: 'D7', m2: 'D8', encA: 'D5', pot: 'A0', phase: ['D9', 'D10', 'D11'] }],
  ['ESP32-C3', 'esp32:esp32:esp32c3', { fan: 'GPIO3', tach: 'GPIO1', esc: 'GPIO4', m1: 'GPIO5', m2: 'GPIO6', encA: 'GPIO7', pot: 'GPIO0', phase: ['GPIO8', 'GPIO9', 'GPIO10'] }],
];
const POT_VREF = 2.5;

for (const [board, fqbn, p] of BOARDS) {
  test(`${board}: motor and output devices follow the firmware and the firmware reads them back`, { skip: !enabled }, async (t) => {
    const ctx = await createContext({ quiet: true });
    const events = [];
    const devices = [
      { id: 'fan', type: 'pwm-fan', pins: { pwm: p.fan, fg: p.tach }, maxRpm: 3000, tauMs: 50 },
      { id: 'esc', type: 'pwm-esc', pins: { signal: p.esc } },
      { id: 'rod', type: 'linear-actuator', pins: { m1: p.m1, m2: p.m2, pot: p.pot }, potVref: POT_VREF },
      { id: 'motor', type: 'dc-motor', pins: { m1: p.m1, m2: p.m2, encA: p.encA }, noLoadRpm: 120, gearRatio: 1, encoderPpr: 10, tauMs: 20 },
      { id: 'bldc', type: 'bldc-3pwm', chip: 'ms8313', polePairs: 7, tied: { en: 1, nsleep: 1, nreset: 1 }, pins: { in1: p.phase[0], in2: p.phase[1], in3: p.phase[2] } },
    ];
    const result = await simulate(ctx, { sketch, fqbn, duration: '3s', circuit: { devices }, onDeviceEvent: (event) => events.push(event) });
    const { fan, esc, rod, bldc } = Object.fromEntries(Object.entries(result.devices).map(([id, device]) => [id, device.state]));
    const serial = result.serial;
    t.diagnostic(serial.trim().split(/\r?\n/).join('; '));
    const [, fanEdges, encoderEdges] = /fan=(\d+) encoder=(\d+)/.exec(serial).map(Number);
    near(fanEdges, 50, 2, 'fan tachometer edges');
    near(encoderEdges, 20, 1, 'encoder edges');
    near(fan.duty, 0.5, 0.005, 'fan duty');
    near(Number(/pot=(\d+)/.exec(serial)[1]), (rod.positionPct / 100) * POT_VREF * 1000, 25, 'potentiometer mV');
    assert.deepEqual([rod.direction, rod.atMinLimit], ['stopped', false]);
    const throttles = events.filter((e) => e.device === 'esc' && e.kind === 'pwm-esc').map((e) => e.data);
    assert.ok(throttles.some((e) => e.armed && Math.abs(e.throttle - 0.5) < 0.02), 'the ESC armed and reached half throttle');
    assert.equal(esc.armed, false, 'the pulses stopped');
    near(bldc.rpm, 1000 / 12 * 60 / 7, 15, 'six-step speed');
    assert.equal(bldc.direction, 'forward');
  });
}
