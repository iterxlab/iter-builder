// Sensirion SGP40：模型输入是芯片报告的原始信号 SRAW_VOC（ticks），库 measureRaw 原样返回；补偿参数按表 10 解码记在 state
export default {
  model: 'sgp40',
  library: { name: 'Adafruit SGP40 Sensor', version: '1.1.4', why: 'Adafruit SGP40 Sensor：库管理器 SGP40 主流驱动（含 Sensirion VOC 指数算法；Sensirion 官方 I2C SGP40 0.1.0 只有原始信号、几乎无人用）' },
  libs: ['Adafruit SGP40 Sensor@1.1.4', 'Adafruit BusIO@1.17.4'], monitor: 'i2c',
  device: (p) => ({ type: 'sgp40', pins: { sda: p.SDA, scl: p.SCL }, sraw: 31234, serial: 0x123456789abc }),
  change: { sraw: 27500 },
  expect: { serial: ['1234', '5678', '9ABC'], first: [31234], second: [27500] }, tol: [0],
  // 写配置：measureRaw(23.5 °C, 41.3 %RH) 的补偿参数（库按表 10 编码，各差不到 1 tick）
  checks: () => [{ device: 'part', path: 'compensationRh', near: [41.3, 0.002] }, { device: 'part', path: 'compensationT', near: [23.5, 0.003] }, { device: 'part', path: 'compensated', equals: true }],
  duration: '4s',
};
