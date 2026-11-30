import { i2c } from '../lib/batch-b-common.mjs';

// VL53L1X：ULD 的 GetDistance 直接是毫米，有效测距 RangeStatus 0。写配置：setI2CAddress(0x2A<<1) 之后在新地址继续测距
export default {
  model: 'vl53l1x',
  library: { name: 'SparkFun VL53L1X 4m Laser Distance Sensor', version: '1.2.12', why: 'SparkFun VL53L1X：包着 ST 官方 ULD 的 Arduino 库，库管理器 VL53L1X 主流（另一主流是 Pololu VL53L1X）' },
  libs: ['SparkFun VL53L1X 4m Laser Distance Sensor@1.2.12'],
  monitor: 'i2c',
  device: (p) => ({ type: 'vl53l1x', pins: i2c(p), mm: 400 }),
  change: { mm: 800 },
  expect: { first: [400, 0], second: [800, 0], third: [800, 0] },
  tol: [0, 0],
  checks: () => [{ device: 'part', path: 'address', equals: 0x2a }],
  duration: '5s',
};
