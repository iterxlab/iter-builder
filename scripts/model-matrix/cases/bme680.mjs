// Bosch BME680（I2C 与 SPI）：Adafruit BME680 驱动 performReading()（强制测量 + 气体加热）。
// 期望：库输出 °C、Pa、%RH、Ω；容差同 test/sim/e3-closeout（整数 ADC 码与气体量程 10 位 ADC 的量化）。
const lib = { name: 'Adafruit BME680 Library', version: '2.0.6', why: 'Adafruit BME680 Library：库管理器 BME680 主流驱动（Bosch 官方 BSEC 是闭源二进制、只支持部分架构），I2C/SPI 都支持' };
const libs = ['Adafruit BME680 Library@2.0.6', 'Adafruit BusIO@1.17.4', 'Adafruit Unified Sensor@1.1.15'];
const base = { temperature: 25, pressure: 1000, humidity: 50, gas: 100000 };
const common = {
  library: lib, libs,
  change: { temperature: -10, pressure: 800, humidity: 100, gas: 200000 },
  expect: { first: [25, 100000, 50, 100000], second: [-10, 80000, 100, 200000] }, tol: [0.02, 3, 0.1, 600],
  // 写配置：过采样 T×8 / P×4 / H×2、加热 150 ms（gas_wait 6 位码 × 倍率：库 calc_heater_dur 把 150 编成 37×4 = 148 ms）
  checks: () => [{ device: 'part', path: 'oversampling', equals: { temperature: 8, pressure: 4, humidity: 2 } }, { device: 'part', path: 'heater.waitMs', equals: 148 }],
  duration: '5s',
};
export default [
  { model: 'bme680', ...common, monitor: 'i2c', device: (p) => ({ type: 'bme680', pins: { sda: p.SDA, scl: p.SCL }, ...base }) },
  { model: 'bme680-spi', sketch: 'bme680_spi', ...common, device: (p) => ({ type: 'bme680-spi', pins: { mosi: p.MOSI, miso: p.MISO, sck: p.SCK, cs: p.CS }, ...base }) },
];
