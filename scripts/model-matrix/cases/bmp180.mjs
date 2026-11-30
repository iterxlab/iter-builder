// Bosch BMP180/BMP085：模型按 3.5 节补偿算法反解原始码（C 主机截断读法），温度 0.1 °C 精确、oss 3 气压最多差 2 Pa（模型文件头）
export default {
  model: 'bmp180',
  library: { name: 'Adafruit BMP085 Library', version: '1.2.4', why: 'Adafruit BMP085 Library：库管理器 BMP180/BMP085 下载最多的驱动（GY-68 模块教程几乎都用它）' },
  libs: ['Adafruit BMP085 Library@1.2.4', 'Adafruit BusIO@1.17.4', 'Adafruit Unified Sensor@1.1.15'], monitor: 'i2c',
  device: (p) => ({ type: 'bmp180', pins: { sda: p.SDA, scl: p.SCL }, temperature: 23.4, pressure: 100653 }),
  change: { temperature: -10.5, pressure: 80000 },
  expect: { first: [23.4, 100653], second: [-10.5, 80000] }, tol: [0.001, 2],
  // 写配置：begin(BMP085_ULTRAHIGHRES) → ctrl_meas oss = 3
  checks: () => [{ device: 'part', path: 'oss', equals: 3 }],
  duration: '4s',
};
