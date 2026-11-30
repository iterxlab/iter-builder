import { i2c, UNIFIED } from '../lib/batch-b-common.mjs';

// 手册增益 1090 LSB/G（1.3 Ga）、440 LSB/G（4.0 Ga）；Adafruit 1.2.4 用自己的 1100/980 与 450/400 系数换 µT（×100）
const at13 = (x, y, z) => [Math.round(x * 1090) / 1100 * 100, Math.round(y * 1090) / 1100 * 100, Math.round(z * 1090) / 980 * 100];
const at40 = (x, y, z) => [Math.round(x * 440) / 450 * 100, Math.round(y * 440) / 450 * 100, Math.round(z * 440) / 400 * 100];
export default {
  model: 'hmc5883l',
  library: { name: 'Adafruit HMC5883 Unified', version: '1.2.4', why: 'Adafruit 官方 HMC5883L 驱动，库管理器 HMC5883L 主流库，GY-271（HMC 版）教程常用' },
  libs: ['Adafruit HMC5883 Unified@1.2.4', UNIFIED],
  monitor: 'i2c',
  device: (p) => ({ type: 'hmc5883l', pins: i2c(p), x: 0.2, y: -0.3, z: 0.4 }),
  change: { x: -0.1, y: 0.5, z: -0.2 },
  expect: { first: at13(0.2, -0.3, 0.4), second: at13(-0.1, 0.5, -0.2), third: at40(-0.1, 0.5, -0.2) },
  tol: [0.01, 0.01, 0.01],
  checks: () => [{ device: 'part', path: 'rangeGauss', equals: 4 }],
  duration: '5s',
};
