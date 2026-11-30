// ams TSL2591：模型输入是参考增益（高）与参考积分（100 ms）下的计数；中增益 / 200 ms 时计数 = floor(输入 × 24.5/400 × 2)（手册图 8 典型增益比）
export default {
  model: 'tsl2591',
  library: { name: 'Adafruit TSL2591 Library', version: '1.4.5', why: 'Adafruit TSL2591 Library：库管理器 TSL2591 几乎唯一的主流驱动（Adafruit 模块与通用 TSL2591 模块教程都用它）' },
  libs: ['Adafruit TSL2591 Library@1.4.5', 'Adafruit BusIO@1.17.4', 'Adafruit Unified Sensor@1.1.15'], monitor: 'i2c',
  device: (p) => ({ type: 'tsl2591', pins: { sda: p.SDA, scl: p.SCL }, ch0: 4800, ch1: 1700 }),
  change: { ch0: 2400, ch1: 500 },
  expect: { first: [4800, 1700], second: [2400, 500], third: [Math.floor(2400 * 24.5 / 400 * 2), Math.floor(500 * 24.5 / 400 * 2)] },
  tol: [0, 0],
  checks: () => [{ device: 'part', path: 'gain', equals: 'medium' }, { device: 'part', path: 'integrationMs', equals: 200 }],
  duration: '5s',
};
