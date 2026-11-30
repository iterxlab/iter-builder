import { i2c, BUSIO } from '../lib/batch-b-common.mjs';

// DS3231：同 DS1307 的 BCD 时间；温度寄存器 0.25 ℃ 分辨率（每 64 s 转换一次，所以只读初始温度）。
// 写配置：writeSqwPinMode(1 Hz) 清 INTCN 与 RS 位：控制寄存器 0x1C → 0x00
export default {
  model: 'ds3231',
  library: { name: 'RTClib', version: '2.1.4', why: 'Adafruit RTClib：库管理器 RTC 类下载量最高的库，DS3231 模块教程通用；依赖 BusIO' },
  libs: ['RTClib@2.1.4', BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'ds3231', pins: i2c(p), time: '2023-07-14T10:20:30', temperature: 27.25 }),
  change: { time: '2030-06-15T12:34:56' },
  expect: { first: [2023, 7, 14, 10, 20, 30], temp: [27.25], second: [2030, 6, 15, 12, 34, 56], third: [2024, 2, 29, 0, 0, 0] },
  tol: { first: [0, 0, 0, 0, 0, 0], temp: [0], second: [0, 0, 0, 0, 0, 0], third: [0, 0, 0, 0, 0, 0] },
  checks: () => [{ device: 'part', path: 'control', equals: 0 }],
  duration: '6s',
};
