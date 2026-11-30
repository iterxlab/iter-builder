// TI TMP102：0.0625 °C/LSB 四舍五入（模型取舍见描述文件）；EM = 1 时 13 位且 D0 = 1，库据 D0 选 13 位解码
const q = (t) => Math.round(t / 0.0625) * 0.0625;
export default {
  model: 'tmp102',
  library: { name: 'SparkFun TMP102 Breakout', version: '1.1.2', why: 'SparkFun TMP102 Breakout：库管理器 TMP102 主流驱动（SparkFun 模块原厂库，通用 TMP102 模块教程都用它）' },
  libs: ['SparkFun TMP102 Breakout@1.1.2'], monitor: 'i2c',
  device: (p) => ({ type: 'tmp102', pins: { sda: p.SDA, scl: p.SCL }, temperature: 23.4 }),
  change: { temperature: -12.3 },
  expect: { first: [q(23.4)], second: [q(-12.3)], limits: [30.5, 28] }, tol: [0.00005, 0.00005],
  // 写配置：扩展模式 EM = 1
  checks: () => [{ device: 'part', path: 'extended', equals: true }],
  duration: '4s',
};
