import { i2c, BUSIO } from '../lib/batch-b-common.mjs';

// PCF8574 准双向口：P0 输出接 MCU G0（MCU 读回低/高），P1 输入由 MCU G1 驱动（库读回低/高）。库的写缓冲初值 0（begin 不读口），pinMode(INPUT) 置该位：最后 P0 写低后锁存 = 0x02
export default {
  model: 'pcf8574',
  library: { name: 'Adafruit PCF8574', version: '1.1.2', why: 'Adafruit 官方 PCF8574 驱动，库管理器 PCF8574 主流库之一（另一主流为 Rob Tillaart PCF8574），Arduino 风格 pinMode/digitalWrite 接口；依赖 BusIO' },
  libs: ['Adafruit PCF8574@1.1.2', BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'pcf8574', pins: { ...i2c(p), p0: p.G0, p1: p.G1 } }),
  expect: { first: [0, 1, 0, 1] },
  tol: [0, 0, 0, 0],
  checks: () => [{ device: 'part', path: 'latch', equals: 0x02 }],
  duration: '4s',
};
