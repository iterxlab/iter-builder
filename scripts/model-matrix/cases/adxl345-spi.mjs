import { spi } from '../lib/batch-b-common.mjs';

// ADXL345 四线 SPI（手册 SPI 模式 3）：FULL_RES 256 LSB/g，SparkFun readAccel 给原始计数。
// 写配置：setRangeSetting(16) + setFullResBit → DATA_FORMAT 0x0B；最后 setRate(50) → BW_RATE 0x09
export default {
  model: 'adxl345-spi',
  sketch: 'adxl345_spi',
  library: { name: 'SparkFun ADXL345 Arduino Library', version: '1.0.0', why: 'SparkFun ADXL345：库管理器里支持硬件 SPI 的 ADXL345 主流库（Adafruit ADXL345 只有软件 SPI，且用 SPI_MODE1，与手册模式 3 不符，不适合作 SPI 基准）' },
  libs: ['SparkFun ADXL345 Arduino Library@1.0.0'],
  device: (p) => ({ type: 'adxl345-spi', pins: spi(p), x: -1.5, y: 0.25, z: 1 }),
  change: { x: 2, y: -0.5, z: 0.75 },
  expect: { first: [-384, 64, 256], second: [512, -128, 192] },
  tol: [0, 0, 0],
  checks: () => [{ device: 'part', path: 'format', equals: 0x0b }, { device: 'part', path: 'bwRate', equals: 0x09 }],
  duration: '4s',
};
