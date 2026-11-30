/**
 * [INPUT]: 依赖 src/index 的 simulate/createContext，test/sim/sketches/tone_beep（真实 tone()）。
 * [OUTPUT]: 端到端证据：UNO（avr8js，Timer2 翻转）与 ESP32-C3（esp-emu，LEDC 经替身）上 80 ms 提示音被时间窗断言 ever active 抓到、没有提示音的窗口 ever 失败；
 *           onCount / lastOnMs / longestOnMs 与 tone() 给的时长一致（误差在一个信号周期加固件计时粒度以内）。
 * [POS]: test/sim 的固件级回归；ITERB_E2E=1 时运行。离线的规则在 host.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

/* tolerance：一个信号周期（2 kHz 0.5 ms、1 kHz 1 ms）加固件自己的计时粒度（AVR 按翻转次数计时为 0；ESP32 的 tone 任务按 1 ms 节拍延时） */
async function checkBeep(t, fqbn, pin, tickMs) {
  const ctx = await createContext({ quiet: true });
  const circuit = {
    devices: [{ id: 'spk', type: 'speaker', pins: { pin } }],
    expect: [
      { device: 'spk', path: 'active', from: '50ms', to: '300ms', mode: 'ever', equals: true },
      { device: 'spk', path: 'active', from: '250ms', to: '390ms', mode: 'ever', equals: true },
      { device: 'spk', path: 'onCount', at: '350ms', equals: 1 },
      { device: 'spk', path: 'lastOnMs', at: '350ms', near: [80, 0.5 + tickMs] },
      { device: 'spk', path: 'lastOnMs', at: '1200ms', near: [500, 1 + tickMs] },
      { device: 'spk', path: 'longestOnMs', at: '1200ms', near: [500, 1 + tickMs] },
      { device: 'spk', path: 'onCount', at: '1200ms', equals: 2 },
    ],
  };
  const err = await simulate(ctx, { sketch: path.join(HERE, 'sketches', 'tone_beep'), fqbn, duration: '1300ms', circuit }).then(() => null, (e) => e);
  assert.equal(err?.code, 'SIM_EXPECTATION_FAILED', 'the window without the prompt must fail');
  const checks = err.details.checks;
  t.diagnostic(`${fqbn}: ${JSON.stringify(checks.map((c) => [c.path, c.actual]))}`);
  assert.deepEqual(checks.map((c) => c.ok), [true, false, true, true, true, true, true], JSON.stringify(checks));
}

test('UNO: an 80 ms tone() beep is caught by an ever-active window, a window without it fails, durations match tone()', { skip: !enabled }, (t) => checkBeep(t, 'arduino:avr:uno', 'D5', 0));
test('ESP32-C3: an 80 ms tone() beep (LEDC) is caught by an ever-active window, a window without it fails, durations match tone()', { skip: !enabled }, (t) => checkBeep(t, 'esp32:esp32:esp32c3', 'GPIO5', 1));
