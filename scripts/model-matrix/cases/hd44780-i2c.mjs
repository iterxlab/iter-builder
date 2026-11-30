export default {
  model: 'hd44780-i2c',
  library: { name: 'LiquidCrystal I2C', version: '1.1.2', why: 'Frank de Brabander LiquidCrystal I2C：库管理器 PCF8574 背板 1602 LCD 下载最多的库（教程几乎都用它）；library.properties 只声明 avr，ESP32 上能否编译正是要验证的' },
  libs: ['LiquidCrystal I2C@1.1.2'],
  sketch: 'hd44780_i2c',
  monitor: 'i2c',
  device: (p) => ({ type: 'hd44780-i2c', pins: { sda: p.SDA, scl: p.SCL } }),
  serial: ['^MM printed'],
  // 写配置：noBacklight() 之后背光关、文字仍在
  checks: () => [{ device: 'part', path: 'lines', equals: ['hello, MM       ', '42              '] }, { device: 'part', path: 'on', equals: true }, { device: 'part', path: 'backlight', equals: false }],
  duration: '3s',
};
