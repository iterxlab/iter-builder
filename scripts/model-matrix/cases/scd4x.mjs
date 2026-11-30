// Sensirion SCD40 / SCD41：官方 Sensirion I2C SCD4x 1.1.0。selfHeating 设 0 使读数等于环境值；
// 温度 = −45 + 175×S/65535、湿度 = 100×S/65535（手册 3.6 节），16 位码量化：容差同 test/sim/e3-closeout（0.004 °C / 0.002 %RH）。
const mk = (model) => ({
  model, sketch: 'scd4x',
  library: { name: 'Sensirion I2C SCD4x', version: '1.1.0', why: 'Sensirion I2C SCD4x：芯片厂 Sensirion 官方 Arduino 驱动（库管理器 SCD40/SCD41 首选）' },
  libs: ['Sensirion I2C SCD4x@1.1.0', 'Sensirion Core@0.7.3'], monitor: 'i2c',
  device: (p) => ({ type: model, pins: { sda: p.SDA, scl: p.SCL }, co2: 800, temperature: 25, humidity: 50, selfHeating: 0 }),
  change: { co2: 1400, temperature: -10, humidity: 100 },
  expect: { first: [800, 25, 50], second: [1400, -10, 100] }, tol: [0, 0.004, 0.002],
  // 写配置：温度补偿 0、海拔 120 m；最后停周期测量回到 idle
  checks: () => [{ device: 'part', path: 'temperatureOffset', equals: 0 }, { device: 'part', path: 'altitude', equals: 120 }, { device: 'part', path: 'mode', equals: 'idle' }],
  duration: '18s',
});
export default [mk('scd40'), mk('scd41')];
