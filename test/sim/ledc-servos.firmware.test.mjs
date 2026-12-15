/**
 * [INPUT]: 依赖 createContext、simulate 和仅使用 Arduino-ESP32 核心的 esp_ledc_servos。
 * [OUTPUT]: 验证两路相反变化的 50 Hz 脉宽、周期和舵机角度。
 * [POS]: ESP32-S3 真实固件仿真回归。使用当前测试环境的 SDK，覆盖有无旧版 MCPWM 的环境。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/esp_ledc_servos/', import.meta.url));

test('ESP32-S3: two independent 50 Hz LEDC servo channels swap pulse widths', { skip: process.env.ITERB_E2E !== '1' }, async () => {
  const ctx = await createContext({ quiet: true });
  const devices = [7, 15].map((pin) => ({
    id: 'servo' + pin, type: 'servo', pins: { signal: 'GPIO' + pin }, minUs: 500, maxUs: 2500,
  }));
  const expect = devices.flatMap(({ id }, i) => ['350ms', '1100ms'].flatMap((at, j) => [
    { device: id, path: 'periodUs', at, equals: 20000 },
    { device: id, path: 'pulseUs', at, near: [i === j ? 1000 : 1500, 0.7] },
    { device: id, path: 'angle', at, near: [i === j ? 45 : 90, 0.1] },
  ]));
  const r = await simulate(ctx, { sketch, fqbn: 'esp32:esp32:esp32s3', duration: '1200ms', circuit: { devices, expect } });
  assert.equal(r.checks.length, expect.length);
  assert.deepEqual(r.checks.filter(({ ok, level }) => ok !== true || level !== 'device'), []);
});
