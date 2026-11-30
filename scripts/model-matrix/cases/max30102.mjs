import { i2c } from '../lib/batch-b-common.mjs';

// MAX30102：setup(0x1F → 6.2 mA, avg 1, Red+IR, 100 sps, 411 µs → 18 位, 16384 nA 量程 → 0.0625 nA/LSB)，bpm 0 不脉动：
// 码 = floor(增益 nA/mA × LED mA / 0.0625)。片上温度 TINT + TFRAC × 0.0625。写配置：setPulseAmplitudeRed(0x0A) → 2.0 mA
const code = (gain, ma) => Math.floor(gain * ma / 0.0625);
export default {
  model: 'max30102',
  library: { name: 'SparkFun MAX3010x Pulse and Proximity Sensor Library', version: '1.1.2', why: 'SparkFun MAX3010x：库管理器 MAX30102/MAX30105 最常用的库（Maxim 无官方 Arduino 库），心率/血氧模块教程几乎都用它' },
  libs: ['SparkFun MAX3010x Pulse and Proximity Sensor Library@1.1.2'],
  monitor: 'i2c',
  device: (p) => ({ type: 'max30102', pins: i2c(p), bpm: 0, temperature: 30.5, redGain: 200, irGain: 250 }),
  change: { temperature: 36.75 },
  expect: {
    first: [code(200, 6.2), code(250, 6.2), 30.5],
    second: [code(200, 6.2), code(250, 6.2), 36.75],
    third: [code(200, 2.0), code(250, 6.2)],
  },
  tol: [0, 0, 0],
  checks: () => [{ device: 'part', path: 'ledCurrentMa.red', near: [2, 0.001] }],
  duration: '5s',
};
