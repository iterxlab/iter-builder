import { i2c, BUSIO, GFX, SSD1306, NEOPIXEL } from '../lib/batch-b-common.mjs';

// TI INA219：总线 4 mV/LSB、分流 10 µV/LSB。Adafruit begin() = setCalibration_32V_2A（CAL 4096、电流 100 µA/LSB、功率 2 mW/LSB）；
// third 在 setCalibration_32V_1A（CAL 10240、40 µA/LSB）之后读
export default {
  model: 'ina219',
  library: { name: 'Adafruit INA219', version: '1.2.3', why: 'Adafruit 官方 INA219 驱动，库管理器 INA219 主流库；依赖闭包按库索引 depends（NeoPixel、GFX、SSD1306、BusIO）' },
  libs: ['Adafruit INA219@1.2.3', NEOPIXEL, GFX, SSD1306, BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'ina219', pins: i2c(p), volts: 12, amps: 0.5, ohms: 0.1 }),
  change: { volts: 5, amps: 1.25 },
  expect: { first: [12, 50, 500, 6000], second: [5, 125, 1250, 6250], third: [5, 125, 1250] },
  tol: [0.004, 0.01, 0.1, 2],
  checks: () => [{ device: 'part', path: 'registers.calibration', equals: 10240 }],
  duration: '5s',
};
