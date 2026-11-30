// Sensirion SGP30：模型输入就是 IAQ 输出（eCO2/TVOC）与原始信号（H2/乙醇），库原样读回；serial 为 48 位，库按 3 个 16 位字保存
export default {
  model: 'sgp30',
  library: { name: 'Adafruit SGP30 Sensor', version: '2.0.3', why: 'Adafruit SGP30 Sensor：库管理器 SGP30 主流驱动（Adafruit 与通用 SGP30 模块教程都用它；Sensirion 没有官方 SGP30 Arduino 库）' },
  libs: ['Adafruit SGP30 Sensor@2.0.3', 'Adafruit BusIO@1.17.4'], monitor: 'i2c',
  device: (p) => ({ type: 'sgp30', pins: { sda: p.SDA, scl: p.SCL }, eco2: 800, tvoc: 120, h2: 12000, ethanol: 18000, serial: 0x123456789abc }),
  change: { eco2: 1400, tvoc: 250, h2: 11000, ethanol: 20000 },
  expect: { serial: ['1234', '5678', '9ABC'], first: [800, 120, 12000, 18000], second: [1400, 250, 11000, 20000] }, tol: [0, 0, 0, 0],
  // 写配置：setHumidity(8200 mg/m³) → 8.8 定点 floor(8200×256×16777 / 2^24) = 2099（库 setHumidity 算式）
  checks: () => [{ device: 'part', path: 'humidityRaw', equals: Math.floor(8200 * 256 * 16777 / 2 ** 24) }],
  duration: '22s',
};
