import { i2c } from '../lib/batch-b-common.mjs';

// TI INA226：总线 1.25 mV/LSB、分流 2.5 µV/LSB；setMaxCurrentShunt(0.8 A, 0.1 Ω) 写校准。setAverage(16) 改 CONFIG 的 AVG 位：0x4127 → 0x4527
export default {
  model: 'ina226',
  library: { name: 'INA226', version: '0.6.6', why: 'Rob Tillaart 的 INA226：库管理器 INA226 的主流库（TI 无官方 Arduino 库）' },
  libs: ['INA226@0.6.6'],
  monitor: 'i2c',
  device: (p) => ({ type: 'ina226', pins: i2c(p), volts: 12, amps: 0.2, ohms: 0.1 }),
  change: { volts: 24, amps: -0.2 },
  expect: { first: [12, 0.02, 0.2], second: [24, -0.02, -0.2] },
  tol: [0.0013, 0.000003, 0.0001],
  checks: () => [{ device: 'part', path: 'registers.config', equals: 0x4527 }],
  duration: '5s',
};
