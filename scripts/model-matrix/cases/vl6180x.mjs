import { i2c, BUSIO, GFX, SSD1306 } from '../lib/batch-b-common.mjs';

// VL6180X：RESULT__RANGE_VAL 是毫米，状态 0 = 有效。readLux(GAIN_1) 把 SYSALS__INTEGRATION_PERIOD 写成 100，
// 手册积分时间 = 码 + 1 = 101 ms，计数 = round(lux/0.32 × 1 × 101/100)；库按 100 ms 换算回 lux = 计数 × 0.32。
const lux = (l) => Math.round(l / 0.32 * 101 / 100) * 0.32;
export default {
  model: 'vl6180x',
  library: { name: 'Adafruit_VL6180X', version: '1.4.4', why: 'Adafruit 官方 VL6180X 驱动，库管理器 VL6180X 主流库（另一是 Pololu VL6180X）；依赖闭包按库索引 depends（SSD1306、GFX、BusIO）' },
  libs: ['Adafruit_VL6180X@1.4.4', SSD1306, GFX, BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'vl6180x', pins: i2c(p), mm: 100, lux: 200 }),
  change: { mm: 50, lux: 64 },
  expect: { first: [100, 0, lux(200)], second: [50, 0, lux(64)], third: [50, 0] },
  tol: [0, 0, 0.01],
  checks: () => [{ device: 'part', path: 'address', equals: 0x2a }],
  duration: '5s',
};
