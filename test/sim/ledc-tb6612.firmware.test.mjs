/**
 * [INPUT]: 依赖 src/index 的 createContext/simulate，sketches/esp_ledc_tb6612。
 * [OUTPUT]: ESP32-C3 上 ledcAttach(20 kHz, 8 位) + ledcWrite 驱动 TB6612 两路：停时 brake/0%，写 106 后 forward、41.41%、20 kHz。
 * [POS]: test/sim 的固件级回归（ITERB_E2E=1）；钉住 ESP32-C3 上 ledcAttach/ledcWrite PWM 输出可被 TB6612 模型正确观测。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/esp_ledc_tb6612/', import.meta.url));

test('ESP32-C3: ledcAttach/ledcWrite PWM reaches both TB6612 channels', { skip: process.env.ITERB_E2E !== '1' }, async () => {
  const ctx = await createContext({ quiet: true });
  const expect = ['a', 'b'].flatMap((c) => [
    { device: 'U2', path: `${c}.dutyPct`, at: '200ms', equals: 0 },
    { device: 'U2', path: `${c}.direction`, at: '600ms', equals: 'forward' },
    { device: 'U2', path: `${c}.dutyPct`, at: '600ms', near: [41.41, 0.5] },
    { device: 'U2', path: `${c}.frequencyHz`, at: '600ms', near: [20000, 50] },
  ]);
  const r = await simulate(ctx, { sketch, fqbn: 'esp32:esp32:esp32c3', duration: '700ms', circuit: {
    devices: [{ id: 'U2', type: 'h-bridge', chip: 'tb6612fng', pins: { ain1: 'GPIO6', ain2: 'GPIO7', pwma: 'GPIO10', bin1: 'GPIO3', bin2: 'GPIO4', pwmb: 'GPIO5' } }],
    expect,
  } });
  assert.deepEqual(r.checks.filter(({ ok, level }) => ok !== true || level !== 'device').map(({ path, at, actual }) => ({ path, at, actual })), []);
});
