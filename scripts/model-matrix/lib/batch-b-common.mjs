/**
 * [INPUT]: boards.mjs 的逻辑引脚表。
 * [OUTPUT]: i2c(p) 默认 I2C 接线、spi(p) 默认 SPI 接线（cs = CS）、常用依赖闭包常量。
 * [POS]: scripts/model-matrix 批次 B 用例的共用小工具。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 */
export const i2c = (p) => ({ sda: p.SDA, scl: p.SCL });
export const spi = (p) => ({ mosi: p.MOSI, miso: p.MISO, sck: p.SCK, cs: p.CS });
export const BUSIO = 'Adafruit BusIO@1.17.4';
export const UNIFIED = 'Adafruit Unified Sensor@1.1.15';
export const GFX = 'Adafruit GFX Library@1.13.0';
export const SSD1306 = 'Adafruit SSD1306@2.5.17';
export const NEOPIXEL = 'Adafruit NeoPixel@1.15.5';
