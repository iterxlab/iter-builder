/**
 * [INPUT]: 依赖 src/index 的 simulate/createContext 与真实 Arduino GPIO 固件；无第三方库。
 * [OUTPUT]: UNO/C3 上低有效蜂鸣器与高有效继电器的 150 ms、350 ms 工作区间（事件、GPIO 时间线与区间表 runs 断言三方一致）；经典 ESP32 如实标记墙钟。
 * [POS]: test/sim 固件级回归；设置 ITERB_E2E=1 启用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/switch_actuator', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

async function run(fqbn, buzzer, relay, duration, expect = []) {
  const events = [];
  const ctx = await createContext({ quiet: true });
  const devices = [
    { id: 'buzzer', type: 'switch-actuator', pins: { pin: buzzer }, kind: 'buzzer-active', activeLevel: 'low', minPulseUs: 1000 },
    { id: 'relay', type: 'switch-actuator', pins: { pin: relay }, kind: 'relay', activeLevel: 'high' },
  ];
  const circuit = { devices, probes: [{ pin: buzzer, path: 'timing' }], expect };
  const result = await simulate(ctx, { sketch, fqbn, duration, circuit, onDeviceEvent: (event) => events.push(event) });
  return { result, events };
}

// One millisecond covers both engines' GPIO observation granularity and
// the firmware instructions between the paired writes and the delay loop.
const granularityMs = 1;
function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) <= granularityMs, `expected ${expected} ms ± ${granularityMs}, observed ${actual} ms`);
}

function pinPulseWidths(edges, pin, active, minimumMs) {
  let start = null;
  const widths = [];
  for (const { pin: name, level, ms } of edges) {
    if (name !== pin) continue;
    if (level === active) start = ms;
    else if (start !== null) {
      if (ms - start >= minimumMs) widths.push(ms - start);
      start = null;
    }
  }
  return widths;
}

for (const [board, fqbn, buzzer, relay, duration] of [
  ['UNO', 'arduino:avr:uno', 'D7', 'D8', '900ms'],
  ['ESP32-C3', 'esp32:esp32:esp32c3', 'GPIO7', 'GPIO10', '3s'],
]) {
  test(`${board}: switch actuators measure the 150 ms and 350 ms firmware pulses`, { skip: !enabled }, async () => {
    // The firmware's pattern: 150 ms on, 30 ms off, 350 ms on.
    const pattern = (device) => ({ device, path: 'intervals', runs: { count: 2, onMs: [149, 351], gapMs: [29, 31] } });
    const { result, events } = await run(fqbn, buzzer, relay, duration, [pattern('buzzer'), pattern('relay')]);
    assert.deepEqual(result.checks.map((c) => [c.device, c.ok, c.level]), [['buzzer', true, 'device'], ['relay', true, 'device']]);
    for (const [id, pin, active, minimumMs] of [['buzzer', buzzer, 0, 1], ['relay', relay, 1, 0]]) {
      const { level, state } = result.devices[id];
      assert.deepEqual([level, state.timing, state.on, state.onCount], ['device', 'controlled', false, 2]);
      const completed = events.filter((event) => event.device === id && event.kind === 'switch-actuator' && !event.data.on && event.data.lastOnMs !== null);
      assert.equal(completed.length, 2);
      console.log(`${id}: ${completed.map((event) => event.data.lastOnMs).join(', ')} ms; total ${state.totalOnMs} ms`);
      near(completed[0].data.lastOnMs, 150);
      near(completed[1].data.lastOnMs, 350);
      near(state.lastOnMs, 350);
      const widths = pinPulseWidths(result.pins, pin, active, minimumMs);
      assert.equal(widths.length, 2);
      const gpioMs = widths[0] + widths[1];
      // The raw GPIO timeline rounds each of the four edges to the nearest µs.
      assert.ok(Math.abs(state.totalOnMs - gpioMs) <= 0.002, `GPIO pulses total ${gpioMs} ms, actuator measured ${state.totalOnMs} ms`);
      assert.deepEqual(state.intervals.map((r) => r.ms), completed.map((event) => event.data.lastOnMs), 'the interval table and the events agree');
    }
    assert.equal(result.probes[0].values[0].value, 'controlled');
  });
}

test('classic ESP32: QEMU switch and pin measurements are marked as wall-clock', { skip: !enabled }, async () => {
  const { result } = await run('esp32:esp32:esp32', 'GPIO25', 'GPIO26', '12s');
  assert.equal(result.clock.controlled, false);
  assert.equal(result.devices.buzzer.state.timing, 'wall');
  assert.equal(result.devices.relay.state.timing, 'wall');
  assert.equal(result.probes[0].values[0].value, 'wall');
});
