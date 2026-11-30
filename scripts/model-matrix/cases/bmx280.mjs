// Bosch BMP280 / BME280（I2C 与四线 SPI）：Adafruit 驱动，强制模式。
// 期望：库输出 °C、Pa（输入 hPa ×100）、%RH；注入温度取 0.01 °C 整数倍，模型按 Bosch 补偿公式反算整数 ADC 码，读回误差来自码量化（容差同 test/sim/e3-closeout）。
const busio = 'Adafruit BusIO@1.17.4';
const unified = 'Adafruit Unified Sensor@1.1.15';
const bmp = { name: 'Adafruit BMP280 Library', version: '3.0.0', why: 'Adafruit BMP280 Library：库管理器 BMP280 主流驱动，Adafruit/通用 GY-BMP280 模块教程都用它，同时支持 I2C 与 SPI' };
const bme = { name: 'Adafruit BME280 Library', version: '2.3.0', why: 'Adafruit BME280 Library：库管理器 BME280 主流驱动（与 SparkFun 版并列，教程最多），同时支持 I2C 与 SPI' };
const i2c = (p) => ({ sda: p.SDA, scl: p.SCL });
const spi = (p) => ({ mosi: p.MOSI, miso: p.MISO, sck: p.SCK, cs: p.CS });
const bmpCheck = () => [{ device: 'part', path: 'oversampling', equals: { temperature: 2, pressure: 16 } }, { device: 'part', path: 'mode', equals: 'sleep' }];
const bmeCheck = () => [{ device: 'part', path: 'oversampling', equals: { temperature: 2, pressure: 16, humidity: 4 } }, { device: 'part', path: 'mode', equals: 'sleep' }];
export default [
  {
    model: 'bmp280', library: bmp, libs: ['Adafruit BMP280 Library@3.0.0', busio, unified], monitor: 'i2c',
    device: (p) => ({ type: 'bmp280', pins: i2c(p), temperature: 25.08, pressure: 1006.53 }),
    change: { temperature: -10, pressure: 800 },
    expect: { first: [25.08, 100653], second: [-10, 80000] }, tol: [0.011, 2], checks: bmpCheck, duration: '4s',
  },
  {
    model: 'bme280', library: bme, libs: ['Adafruit BME280 Library@2.3.0', busio, unified], monitor: 'i2c',
    device: (p) => ({ type: 'bme280', pins: i2c(p), temperature: 25.08, pressure: 1006.53, humidity: 50 }),
    change: { temperature: -10, pressure: 800, humidity: 100 },
    expect: { first: [25.08, 100653, 50], second: [-10, 80000, 100] }, tol: [0.011, 2, 0.05], checks: bmeCheck, duration: '4s',
  },
  {
    model: 'bmp280-spi', sketch: 'bmp280_spi', library: bmp, libs: ['Adafruit BMP280 Library@3.0.0', busio, unified],
    device: (p) => ({ type: 'bmp280-spi', pins: spi(p), temperature: 25.08, pressure: 1006.53 }),
    change: { temperature: -10, pressure: 800 },
    expect: { first: [25.08, 100653], second: [-10, 80000] }, tol: [0.011, 2], checks: bmpCheck, duration: '4s',
  },
  {
    model: 'bme280-spi', sketch: 'bme280_spi', library: bme, libs: ['Adafruit BME280 Library@2.3.0', busio, unified],
    device: (p) => ({ type: 'bme280-spi', pins: spi(p), temperature: 25.08, pressure: 1006.53, humidity: 50 }),
    change: { temperature: -10, pressure: 800, humidity: 100 },
    expect: { first: [25.08, 100653, 50], second: [-10, 80000, 100] }, tol: [0.011, 2, 0.05], checks: bmeCheck, duration: '4s',
  },
];
