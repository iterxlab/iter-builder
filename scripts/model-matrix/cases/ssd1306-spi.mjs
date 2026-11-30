import { monoVerify } from '../lib/batch-d-mono.mjs';
export default {
  model: 'ssd1306-spi',
  library: { name: 'Adafruit SSD1306', version: '2.5.17', why: 'Adafruit SSD1306：库管理器 SSD1306 主流库，四线 SPI 模块用它的 SPI 构造函数（examples/ssd1306_128x64_spi）' },
  libs: ['Adafruit SSD1306@2.5.17', 'Adafruit GFX Library@1.13.0', 'Adafruit BusIO@1.17.4'],
  sketch: 'ssd1306_spi',
  device: (p) => ({ type: 'ssd1306-spi', pins: { mosi: p.MOSI, sck: p.SCK, dc: p.DC, cs: p.CS, rst: p.RST } }),
  serial: ['^MM drawn'],
  checks: () => [{ device: 'part', path: 'on', equals: true }, { device: 'part', path: 'inverted', equals: true }],
  verify: monoVerify,
  duration: '4s',
};
