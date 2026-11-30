import { i2c, BUSIO, UNIFIED } from '../lib/batch-b-common.mjs';

// ADXL345：setRange 同时置 FULL_RES，任何量程都是手册典型 256 LSB/g（3.9 mg/LSB）；Adafruit 库按 4 mg/LSB（× 0.004 × 9.80665）换 m/s²，
// 所以读数 = round(g × 256) × 0.004 × 9.80665（库自身约 2.4 % 的换算偏差，不是模型问题）。写配置：setRange(16G) → DATA_FORMAT 0x0B；setDataRate(50 Hz) → BW_RATE 0x09
const G = 9.80665;
const lib = (g) => Math.round(g * 256) * 0.004 * G;
export default {
  model: 'adxl345',
  library: { name: 'Adafruit ADXL345', version: '1.3.4', why: 'Adafruit 官方 ADXL345 Unified 驱动，库管理器 ADXL345 主流库，GY-291 模块教程常用；依赖 Unified Sensor、BusIO' },
  libs: ['Adafruit ADXL345@1.3.4', UNIFIED, BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'adxl345', pins: i2c(p), x: 0.5, y: -1, z: 1.5 }),
  change: { x: -2, y: 0.5, z: -1 },
  expect: { first: [lib(0.5), lib(-1), lib(1.5)], second: [lib(-2), lib(0.5), lib(-1)] },
  tol: [0.0005, 0.0005, 0.0005],
  checks: () => [{ device: 'part', path: 'format', equals: 0x0b }, { device: 'part', path: 'bwRate', equals: 0x09 }],
  duration: '4s',
};
