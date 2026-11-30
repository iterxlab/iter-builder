/**
 * [INPUT]: 依赖 src/index 的 simulate/createContext 与 generic_a_modules 真实 UNO 固件（只用 Arduino 核心的 digitalRead / attachInterrupt / digitalWrite / analogWrite）。
 * [OUTPUT]: A 层通用族在真实固件下的证据：LM393 避障 DO 的下降沿中断计数、TTP223 的 0.5 s 稳定时间与 220 ms / 60 ms 响应、
 *           AS312 PIR 的 2.3 s 保持、NE555 单稳态继电器的 400 ms 吸合，以及 L298P DIR/PWM 叠插板与 DRV8837（nSLEEP 接电源轨）驱动 dc-motor。
 * [POS]: test/sim 固件级回归；设置 ITERB_E2E=1 启用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/generic_a_modules/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

/* 固件轮询一圈（串口打印占几百微秒）+ millis() 的 1 ms 分辨率 */
const nearMs = (actual, expected, label) => assert.ok(Math.abs(actual - expected) <= 2, `${label}: firmware saw ${actual} ms, expected ${expected} ms`);

/* UNO 低熔丝 0xFF 的上电复位时间（16K CK + 14 CK + 65 ms，HOST_CONTRACT §4.1 boot.startup）：固件的 millis() 从复位释放起算。
   固件按 millis() 排的动作落在宿主时刻 millis + RESET_MS；模块的物理过程（触摸、PIR）按宿主时刻走，固件打印的 millis 是宿主时刻 − RESET_MS */
const RESET_MS = ((16384 + 14) / 16 + 65000) / 1000;
const host = (fwMs) => fwMs + RESET_MS;   /* 毫秒数（数字原样取，字符串会按整毫秒取整） */

test('UNO: generic A-layer modules (LM393 DO, TTP223, AS312, NE555 relay, L298P DIR/PWM, DRV8837) under real firmware', { skip: !enabled }, async (t) => {
  const ctx = await createContext({ quiet: true });
  const devices = [
    { id: 'obstacle', type: 'digital-sensor', chip: 'lm393', pins: { out: 'D2' } },
    { id: 'touch', type: 'touch-key', pins: { out: 'D3' } },
    { id: 'pir', type: 'pir', pins: { out: 'D4' } },
    { id: 'relay', type: 'timing-relay', delayMs: 400, pins: { trigger: 'D7' } },
    { id: 'shield', type: 'h-bridge', chip: 'l298p-dir-pwm', pins: { dira: 'D12', pwma: 'D10', out1: 'net:SA1', out2: 'net:SA2' } },
    { id: 'shieldMotor', type: 'dc-motor', pins: { m1: 'net:SA1', m2: 'net:SA2' } },
    { id: 'drv', type: 'h-bridge', chip: 'drv8837', tied: { nsleep: 1 }, pins: { in1: 'D5', in2: 'D6' } },
  ];
  const set = (at, device, args) => ({ at, device, action: 'set', ...args });
  const stimuli = [
    set('100ms', 'obstacle', { detected: true }), set('150ms', 'obstacle', { detected: false }),
    set('500ms', 'obstacle', { detected: true }), set('520ms', 'obstacle', { detected: false }),
    set('200ms', 'pir', { motion: true }), set('300ms', 'pir', { motion: false }),
    set('300ms', 'touch', { touched: true }), set('1000ms', 'touch', { touched: false }),
    set('1500ms', 'touch', { touched: true }), set('1600ms', 'touch', { touched: false }),
  ];
  const expect = [
    /* 固件在 millis 300 拉低触发、400 起驱动、800 反转、1200 停：这些检查都按固件时间写，换成宿主时刻 */
    { device: 'relay', path: 'on', from: host(305), to: host(695), mode: 'always', equals: true },
    { device: 'relay', path: 'on', from: host(705), to: '2s', mode: 'never', equals: true },
    { device: 'relay', path: 'lastOnMs', at: '2s', near: [400, 0.1] },
    { device: 'shield', path: 'a.direction', at: host(600), equals: 'forward' },
    { device: 'shield', path: 'a.direction', at: host(1000), equals: 'reverse' },
    { device: 'shield', path: 'a.direction', at: host(1300), equals: 'coast' },
    { device: 'shieldMotor', path: 'rpm', at: host(790), min: 150 },
    { device: 'shieldMotor', path: 'rpm', at: host(1190), max: -150 },
    { device: 'drv', path: 'a.direction', at: host(600), equals: 'forward' },
    { device: 'drv', path: 'a.dutyPct', at: host(600), near: [50, 1] },
    { device: 'drv', path: 'a.direction', at: host(1300), equals: 'brake' },
    { device: 'pir', path: 'lastOnMs', at: '2.8s', near: [2400, 0.1] },
  ];
  const result = await simulate(ctx, { sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', duration: '2800ms', circuit: { devices, stimuli, expect } });
  assert.equal(result.clock.controlled, true);
  assert.ok(Math.abs(result.boot.startup.powerOns[0].runAt - RESET_MS * 1000) < 1e-6, `reset released at ${result.boot.startup.powerOns[0].runAt} us`);
  assert.deepEqual(result.checks.filter(({ ok }) => ok !== true), [], 'every device check passes');
  assert.ok(result.checks.every(({ level }) => level === 'device'));

  const lines = result.serial.split(/\r?\n/).filter(Boolean);
  assert.deepEqual(lines.filter((l) => l.startsWith('O')), ['O1', 'O2'], 'two falling edges on INT0, one per detection');
  /* 宿主时刻：300 ms 摸上，0.5 s 稳定时间到 500 ms 才开始检测，低功耗首次响应 220 ms → 720 ms；1000 ms 松开 → 1060 ms；
     1500 ms 再摸仍在快速模式（松开后 12 s 内）→ 1560 ms，1600 ms 松开 → 1660 ms。固件打印的是 millis（宿主时刻 − RESET_MS） */
  const at = (tag) => lines.filter((l) => l.startsWith(tag)).map((l) => Number(l.split('@')[1]) + RESET_MS);
  const touchOn = at('T1'); const touchOff = at('T0');
  assert.equal(touchOn.length, 2, result.serial);
  nearMs(touchOn[0], 720, 'touch recognized'); nearMs(touchOff[0], 1060, 'touch released');
  nearMs(touchOn[1], 1560, 'fast-mode touch'); nearMs(touchOff[1], 1660, 'fast-mode release');
  /* AS312（宿主时刻）：200 ms 有人即高，300 ms 运动结束后 TOH 2.3 s → 2600 ms */
  nearMs(at('P1')[0], 200, 'PIR high'); nearMs(at('P0')[0], 2600, 'PIR low');
  t.diagnostic(`${result.checks.length} device checks; serial: ${lines.join(' ')}`);
});
