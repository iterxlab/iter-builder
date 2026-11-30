// Sensirion SCD30：测量值以 IEEE754 float 传输（接口说明 1.1 节），注入取二进制可精确表示的值，读回应当逐位相同；
// SparkFun 1.0.20 的 getCO2() 返回 uint16_t（(uint16_t)co2 截断），所以 CO2 期望取整数部分
export default {
  model: 'scd30',
  library: { name: 'SparkFun SCD30 Arduino Library', version: '1.0.20', why: 'SparkFun SCD30 Arduino Library：库管理器 SCD30 下载最多的驱动（Sensirion 官方 arduino-i2c-scd30 较新、教程少）' },
  libs: ['SparkFun SCD30 Arduino Library@1.0.20'], monitor: 'i2c',
  device: (p) => ({ type: 'scd30', pins: { sda: p.SDA, scl: p.SCL }, co2: 812.5, temperature: 23.25, humidity: 45.5 }),
  change: { co2: 1450.25, temperature: -8.5, humidity: 77.75 },
  expect: { first: [812, 23.25, 45.5], second: [1450, -8.5, 77.75] },
  tol: [0, 0.001, 0.001],
  // 写配置：连续测量 2 s 间隔、海拔补偿 120 m
  checks: () => [{ device: 'part', path: 'continuous', equals: true }, { device: 'part', path: 'intervalS', equals: 2 }, { device: 'part', path: 'altitudeM', equals: 120 }],
  duration: '14s',
};
