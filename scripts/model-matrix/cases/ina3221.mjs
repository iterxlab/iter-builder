import { i2c, BUSIO } from '../lib/batch-b-common.mjs';

// INA3221：分流 40 µV/LSB、总线 8 mV/LSB（注入值都落在整 LSB 上）；库 getCurrentAmps = 分流电压 / setShuntResistance 的阻值。
// 写配置：setAveragingMode(16) 改 CONFIG 的 AVG 位：复位 0x7127 → 0x7527
export default {
  model: 'ina3221',
  library: { name: 'Adafruit INA3221 Library', version: '1.0.3', why: 'Adafruit 官方 INA3221 驱动（库管理器另有 Beast Devices INA3221 0.0.1、Rob Tillaart INA3221_RT），Adafruit 的模块配套；依赖 BusIO' },
  libs: ['Adafruit INA3221 Library@1.0.3', BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'ina3221', pins: i2c(p), volts1: 5, amps1: 0.5, volts2: 12, amps2: -0.2, volts3: 3.2, amps3: 0.1 }),
  change: { volts1: 7.6, amps1: 1 },
  expect: { first: [5, 0.5, 12, -0.2, 3.2, 0.1], second: [7.6, 1, 12, -0.2, 3.2, 0.1] },
  tol: [0.0001, 0.0001, 0.0001, 0.0001, 0.0001, 0.0001],
  checks: () => [{ device: 'part', path: 'config', equals: 0x7527 }],
  duration: '4s',
};
