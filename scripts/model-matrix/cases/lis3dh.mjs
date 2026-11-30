import { i2c, BUSIO, UNIFIED } from '../lib/batch-b-common.mjs';

export default {
  model: 'lis3dh',
  library: { name: 'Adafruit LIS3DH', version: '1.3.0', why: 'Adafruit 官方 LIS3DH 驱动，库管理器搜 LIS3DH 的主流库（ST 没有官方 Arduino 库），模块教程常用' },
  libs: ['Adafruit LIS3DH@1.3.0', UNIFIED, BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'lis3dh', pins: i2c(p), x: 0.25, y: -0.5, z: 1 }),
  change: { x: -1, y: 0.125, z: 0.5 },
  // 正常模式 10 位：±2 g 4 mg/digit；third 在 setRange(4G) 之后（8 mg/digit，0.125 g 落在两级之间）
  expect: { first: [0.25, -0.5, 1], second: [-1, 0.125, 0.5], third: [-1, 0.125, 0.5] },
  tol: { first: [0.002, 0.002, 0.002], second: [0.002, 0.002, 0.002], third: [0.004, 0.008, 0.004] },
  checks: () => [{ device: 'part', path: 'range', equals: 4 }],
  duration: '5s',
};
