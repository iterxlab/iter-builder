import { sht31Lib, sht4xLib, ahtLib } from '../lib/batch-a-codec.mjs';

const i2c = (p) => ({ sda: p.SDA, scl: p.SCL });
// 串口打 4 位小数，float32 解码误差 < 1e-4：容差 2e-4 只覆盖打印舍入
const tol = [0.0002, 0.0002];
export default [
  {
    model: 'sht3x',
    library: { name: 'Adafruit SHT31 Library', version: '2.2.2', why: 'Adafruit SHT31 Library：库管理器 SHT30/SHT31 主流驱动，Adafruit 与常见 SHT3x 模块教程都用它（Sensirion 官方 arduino-i2c-sht3x 较新、用得少）' },
    libs: ['Adafruit SHT31 Library@2.2.2', 'Adafruit BusIO@1.17.4'], monitor: 'i2c',
    device: (p) => ({ type: 'sht3x', pins: i2c(p), temperature: 23.5, humidity: 41.3 }),
    change: { temperature: -12.25, humidity: 87.6 },
    expect: { first: sht31Lib(23.5, 41.3), second: sht31Lib(-12.25, 87.6), heater: [1] }, tol,
    // 写配置：heater(true) 发 0x306D，状态寄存器 bit13 置位
    checks: () => [{ device: 'part', path: 'heater', equals: true }],
    duration: '4s',
  },
  {
    model: 'sht4x',
    library: { name: 'Adafruit SHT4x Library', version: '1.0.5', why: 'Adafruit SHT4x Library：库管理器 SHT40/41/45 主流驱动（Sensirion 官方 arduino-i2c-sht4x 依赖 Sensirion Core，教程较少）' },
    libs: ['Adafruit SHT4x Library@1.0.5', 'Adafruit BusIO@1.17.4', 'Adafruit Unified Sensor@1.1.15'], monitor: 'i2c',
    device: (p) => ({ type: 'sht4x', pins: i2c(p), temperature: 23.5, humidity: 41.3, serial: 0x12345678 }),
    change: { temperature: -12.25, humidity: 87.6 },
    expect: { serial: ['12345678'], first: sht4xLib(23.5, 41.3), second: sht4xLib(-12.25, 87.6) }, tol,
    // 写配置：setPrecision(MED) 之后第二次测量用 0xF6（表 8 中重复性）
    verify: (r) => {
      const recent = r.devices?.bus?.state?.recent ?? [];
      const cmds = recent.filter((t) => t.address === 0x44 && t.write && t.ack && t.bytes.length === 1).map((t) => t.bytes[0]);
      return [{ what: 'medium-precision command 0xF6 sent after setPrecision', ok: cmds.includes(0xf6), detail: `commands ${cmds.map((c) => c.toString(16)).join(' ')}` }];
    },
    duration: '4s',
  },
  {
    model: 'aht',
    library: { name: 'Adafruit AHTX0', version: '2.0.6', why: 'Adafruit AHTX0：库管理器 AHT10/AHT20 主流驱动（AHT20 模块与 AHT20+BMP280 组合板教程都用它）' },
    libs: ['Adafruit AHTX0@2.0.6', 'Adafruit BusIO@1.17.4', 'Adafruit Unified Sensor@1.1.15'], monitor: 'i2c',
    device: (p) => ({ type: 'aht', pins: i2c(p), model: 'aht20', calibrated: true, temperature: 23.5, humidity: 43.125 }),
    change: { temperature: -5, humidity: 88.5 },
    expect: { first: ahtLib(23.5, 43.125), second: ahtLib(-5, 88.5) }, tol,
    duration: '4s',
  },
];
