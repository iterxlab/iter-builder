import { i2c, BUSIO } from '../lib/batch-b-common.mjs';

// DS1307：BCD 时间寄存器随仿真时间走秒；adjust 写入 2024-02-28 23:59:59，1.1 s 后跨入闰日。写配置：writeSqwPinMode(1 Hz) → 控制寄存器 SQWE 置位
export default {
  model: 'ds1307',
  library: { name: 'RTClib', version: '2.1.4', why: 'Adafruit RTClib：库管理器 RTC 类下载量最高的库，DS1307/DS3231 模块教程通用；依赖 BusIO' },
  libs: ['RTClib@2.1.4', BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'ds1307', pins: i2c(p), time: '2023-07-14T10:20:30' }),
  change: { time: '2030-06-15T12:34:56' },
  expect: { first: [2023, 7, 14, 10, 20, 30], second: [2030, 6, 15, 12, 34, 56], third: [2024, 2, 29, 0, 0, 0] },
  tol: [0, 0, 0, 0, 0, 0],
  checks: () => [{ device: 'part', path: 'running', equals: true }, { device: 'part', path: 'flags.sqwe', equals: true }],
  duration: '6s',
};
