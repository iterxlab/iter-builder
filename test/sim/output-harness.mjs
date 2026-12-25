/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同与设备世界。
 * [OUTPUT]: bench(devices)：手动时钟的设备世界，set / pwm / pulse 驱动 MCU 脚，out 读网，volts 读模拟脚，edges 数一只脚的边沿；near、INVALID 断言工具。
 * [POS]: test/sim 电机与输出器件离线测试共用的台架；不需要固件与工具链。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

export async function bench(devices) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, adcPin: (pin) => pin.startsWith('A'), analog: () => {} };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges', 'pulses', 'analog'], resolve: (n) => (/^[DA]\d+$/.test(n) ? n : null), hw });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const b = {
    port, events,
    now: () => t,
    state: (id) => w.report()[id].state,
    send: (stimulus) => { w.send(stimulus); w.pump(); },
    out: (pin) => port.level(pin),
    volts: (pin) => port.analogs.get(pin),
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    set: (levels) => { for (const [pin, level] of Object.entries(levels)) port.driver(pin, level, null); },
    /* count 个周期：高 highUs、低 periodUs − highUs */
    pwm(pin, highUs, periodUs, count) {
      for (let i = 0; i < count; i++) {
        if (highUs > 0) { b.set({ [pin]: 1 }); b.advance(highUs); }
        if (highUs < periodUs) { b.set({ [pin]: 0 }); b.advance(periodUs - highUs); }
      }
    },
    /* 在 us 时间里每 stepUs 看一次脚，返回 [时刻, 电平] 的变化 */
    edges(pin, us, stepUs) {
      const seen = []; let last = port.level(pin);
      for (const end = t + us; t < end;) {
        b.advance(stepUs);
        const level = port.level(pin);
        if (level !== last) { seen.push([t, level]); last = level; }
      }
      return seen;
    },
  };
  return b;
}

export const near = (actual, expected, tolerance, what = '') => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} vs ${expected} ± ${tolerance}`);
export const INVALID = (pattern) => (e) => e.code === 'SIM_CIRCUIT_INVALID' && pattern.test(e.message);
