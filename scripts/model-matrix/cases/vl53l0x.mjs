import { i2c } from '../lib/batch-b-common.mjs';

// VL53L0X：RESULT_RANGE 直接是毫米；Pololu 单次测距返回距离字，timeoutOccurred 0。写配置：setAddress(0x2A) 之后在新地址继续测距
export default {
  model: 'vl53l0x',
  library: { name: 'VL53L0X', version: '1.3.1', why: 'Pololu VL53L0X：库管理器 VL53L0X 的主流库（比 ST API 移植轻，UNO 能装下，模块教程最常用）' },
  libs: ['VL53L0X@1.3.1'],
  monitor: 'i2c',
  device: (p) => ({ type: 'vl53l0x', pins: i2c(p), mm: 300 }),
  change: { mm: 700 },
  expect: { first: [300, 0], second: [700, 0], third: [700, 0] },
  tol: [0, 0],
  checks: () => [{ device: 'part', path: 'address', equals: 0x2a }],
  duration: '5s',
};
