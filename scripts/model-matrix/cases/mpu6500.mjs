import { i2c } from '../lib/batch-b-common.mjs';

// MPU9250_WE 用 250/32768 把陀螺计数换成 °/s（手册 131 LSB/(°/s)），期望值按库的系数算
const gyro = (dps) => Math.round(dps * 131) * 250 / 32768;
export default {
  model: 'mpu6500',
  library: { name: 'MPU9250_WE', version: '1.2.17', why: 'Wolfgang Ewald 的 MPU9250_WE：库管理器里同时覆盖 MPU6500 与 MPU9250 的主流库（带 MPU6500_WE 类），示例齐全；MPU9250 的 AK8963 磁力计不在本模型内，只测加速度/陀螺/温度' },
  libs: ['MPU9250_WE@1.2.17'],
  monitor: 'i2c',
  device: (p) => ({ type: 'mpu6500', pins: i2c(p), ax: 0.25, ay: -0.5, az: 1, gx: 90, temperature: 25 }),
  change: { ax: 0.5, ay: 0.75, az: -1, gx: -45, temperature: -10 },
  // ±2 g 16384 LSB/g；third 在 setAccRange(4G) 之后读（8192 LSB/g）
  expect: {
    first: [0.25, -0.5, 1, gyro(90), 25],
    second: [0.5, 0.75, -1, gyro(-45), -10],
    third: [0.5, 0.75, -1],
  },
  tol: [0.0002, 0.0002, 0.0002, 0.01, 0.005],
  checks: () => [{ device: 'part', path: 'accelRange', equals: 4 }],
  duration: '5s',
};
