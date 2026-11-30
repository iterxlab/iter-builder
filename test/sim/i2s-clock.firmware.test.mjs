/**
 * [INPUT]: 依赖 src/index 的 createContext/simulate，sketches/esp_i2s_clock（真实 ESP_I2S 库）。
 * [OUTPUT]: ESP32-C3 / S3（esp-emu 受控时钟）上新版 I2S 的通道状态机证据：
 *           逐个读 800 个 8 kHz 采样占 100 ms 固件时间（按字节被时钟搬进来的时刻等，以前取整毫秒、单采样不等，20 ms 就读完）；
 *           enable 到 disable 之间 BCLK = 8 kHz × 32 位槽 × 2 = 512 kHz、WS = 8 kHz、占空比 50%，来源 i2s-bclk / i2s-ws，end() 之后两只脚没有时钟，重开又有；
 *           end() 不阻塞、返回 true，重开照常读到麦克风。
 * [POS]: test/sim 的固件级回归；ITERB_E2E=1（npm run test:sim）才运行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/esp_i2s_clock/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

const running = (at) => [
  { pin: 'GPIO4', path: 'frequencyHz', at, equals: 512000 },
  { pin: 'GPIO4', path: 'dutyPct', at, equals: 50 },
  { pin: 'GPIO4', path: 'peripheralClock', at, equals: 'i2s-bclk' },
  { pin: 'GPIO5', path: 'frequencyHz', at, equals: 8000 },
  { pin: 'GPIO5', path: 'peripheralClock', at, equals: 'i2s-ws' },
];
const stopped = (at) => [
  { pin: 'GPIO4', path: 'frequencyHz', at, equals: 0 },
  { pin: 'GPIO4', path: 'peripheralClock', at, equals: null },
  { pin: 'GPIO5', path: 'frequencyHz', at, equals: 0 },
];

for (const [board, fqbn] of [['ESP32-C3', 'esp32:esp32:esp32c3'], ['ESP32-S3', 'esp32:esp32:esp32s3']]) {
  test(`${board}: ESP_I2S reads are paced by the I2S clock and BCLK/WS run only while the channel is enabled`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const expect = [...stopped('60ms'), ...running('150ms'), ...stopped('270ms'), ...running('360ms'), { device: 'mic', path: 'sent', at: '400ms', min: 800 }];
    const r = await simulate(ctx, { sketch, fqbn, duration: '500ms', circuit: {
      devices: [{ id: 'mic', type: 'i2s-mic', pins: { bclk: 'GPIO4', ws: 'GPIO5', dout: 'GPIO6' } }],
      stimuli: [{ at: 0, device: 'mic', action: 'samples', data: Array.from({ length: 2000 }, (_, i) => (i % 64) * 100) }],
      expect,
    } });
    assert.equal(r.clock.controlled, true);
    assert.deepEqual(r.checks.filter(({ ok }) => ok !== true).map(({ pin, device, path, at, actual }) => ({ pin, device, path, at, actual })), []);
    assert.match(r.serial, /begin=1\r?\nend=1\r?\nbegin=1/);
    const mark = r.pins.filter(({ pin }) => pin === 'GPIO7').map(({ ms, level }) => [ms, level]);
    const rise = mark.find(([, level]) => level === 1)[0];
    const fall = mark.find(([ms, level]) => level === 0 && ms > rise)[0];
    /* 800 个采样 ÷ 8 kHz = 100 ms；读之外的固件开销（主机往返）在微秒量级 */
    assert.ok(Math.abs(fall - rise - 100) < 1, `800 samples took ${(fall - rise).toFixed(3)} ms`);
  });
}
