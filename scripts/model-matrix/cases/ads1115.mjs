import { i2c, BUSIO } from '../lib/batch-b-common.mjs';

// 手册表 7-3：码 = VIN / FSR × 2^(n−1)。ADS1115 16 位；ADS1015 12 位左对齐，Adafruit 库右移 4 位给 12 位码。
// GAIN_ONE ±4.096 V、GAIN_TWO ±2.048 V。写配置：startADCReading(continuous) → MODE = 连续
// 超出满量程钳在 +FS 码（2.25 V 在 ±2.048 V 量程下饱和）
const code = (v, fsr, bits) => Math.min(2 ** (bits - 1) - 1, Math.round(v / fsr * 2 ** (bits - 1)));
const make = (type, bits) => ({
  model: type,
  library: { name: 'Adafruit ADS1X15', version: '2.6.2', why: 'Adafruit ADS1X15：库管理器 ADS1115/ADS1015 下载最多的库（TI 无官方 Arduino 库）；依赖 BusIO' },
  libs: ['Adafruit ADS1X15@2.6.2', BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type, pins: i2c(p), ain0: 1.5, ain1: 0.3 }),
  change: { ain0: 2.25 },
  expect: {
    first: [code(1.5, 4.096, bits), code(0.3, 4.096, bits)],
    second: [code(2.25, 4.096, bits), code(0.3, 4.096, bits)],
    third: [code(2.25, 2.048, bits), code(0.3, 2.048, bits)],
    cont: [code(2.25, 2.048, bits)],
  },
  tol: [0, 0],
  checks: () => [{ device: 'part', path: 'mode', equals: 'continuous' }],
  duration: '4s',
});
export default make('ads1115', 16);
export const ads1015 = make('ads1015', 12);
