import { sht2xLib } from '../lib/batch-a-codec.mjs';

const i2c = (p) => ({ sda: p.SDA, scl: p.SCL });
const tol = [0.0002, 0.0002];
export default [
  {
    model: 'sht2x',
    library: { name: 'SHT2x', version: '0.5.6', why: 'SHT2x（Rob Tillaart）：库管理器 SHT20/SHT21/SHT25 维护最活跃、覆盖整个家族的驱动（Sensirion 没有 SHT2x 官方 Arduino 库）' },
    libs: ['SHT2x@0.5.6'], monitor: 'i2c',
    device: (p) => ({ type: 'sht2x', pins: i2c(p), temperature: 23.5, humidity: 41.3 }),
    change: { temperature: -12.25, humidity: 87.6 },
    expect: { first: sht2xLib(23.5, 41.3), second: sht2xLib(-12.25, 87.6), third: sht2xLib(-12.25, 87.6, 32, 32) }, tol,
    // 写配置：setResolution(3) 改用户寄存器 bit7/bit0 = 11
    checks: () => [{ device: 'part', path: 'resolution', equals: 'RH11/T11' }],
    duration: '4s',
  },
  {
    model: 'htu21d',
    library: { name: 'Adafruit HTU21DF Library', version: '1.1.2', why: 'Adafruit HTU21DF Library：库管理器 HTU21D(F) 主流驱动（GY-21 模块教程大多用它，SparkFun HTU21D 次之）' },
    libs: ['Adafruit HTU21DF Library@1.1.2', 'Adafruit BusIO@1.17.4'], monitor: 'i2c',
    device: (p) => ({ type: 'htu21d', pins: i2c(p), temperature: 23.5, humidity: 41.3 }),
    change: { temperature: -12.25, humidity: 87.6 },
    expect: { first: sht2xLib(23.5, 41.3), second: sht2xLib(-12.25, 87.6) }, tol,
    duration: '4s',
  },
];
