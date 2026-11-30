import { i2c, BUSIO, UNIFIED, GFX, SSD1306 } from '../lib/batch-b-common.mjs';

const G = 9.80665;
const tempOf = (c) => Math.round((c - 36.53) * 340) / 340 + 36.53;   // 手册：Temp = raw/340 + 36.53
export default {
  model: 'mpu6050',
  library: { name: 'Adafruit MPU6050', version: '2.2.9', why: 'Adafruit 官方 MPU6050 驱动（Unified Sensor 体系），库管理器 MPU6050 主流库之一，GY-521 模块教程常用；依赖闭包按库索引 depends（BusIO、Unified Sensor、GFX、SSD1306）' },
  libs: ['Adafruit MPU6050@2.2.9', BUSIO, UNIFIED, GFX, SSD1306],
  monitor: 'i2c',
  device: (p) => ({ type: 'mpu6050', pins: i2c(p), ax: 1, ay: -0.5, az: 0.25, gx: 90, temperature: 25 }),
  change: { ax: 0.5, ay: 1.5, az: -1, gx: -45, temperature: 40 },
  // ±2 g：16384 LSB/g，库换 m/s²；±250 °/s：131 LSB/(°/s)，库换 rad/s。third 在 setAccelerometerRange(8G) 之后读（4096 LSB/g）
  expect: {
    first: [G, -G / 2, G / 4, Math.PI / 2, tempOf(25)],
    second: [G / 2, 1.5 * G, -G, -Math.PI / 4, tempOf(40)],
    third: [G / 2, 1.5 * G, -G],
  },
  tol: [0.0002, 0.0002, 0.0002, 0.0002, 0.001],
  checks: () => [{ device: 'part', path: 'accelRange', equals: 8 }, { device: 'part', path: 'gyroRange', equals: 500 }],
  duration: '5s',
};
