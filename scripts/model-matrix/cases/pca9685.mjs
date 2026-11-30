import { i2c, BUSIO } from '../lib/batch-b-common.mjs';

// PCA9685：setPWMFreq(50) → 库算 prescale = (uint8)(25 MHz/(4096×50) + 0.5 − 1) = 121，频率 25 MHz/4096/122 ≈ 50.03 Hz；
// setPWM(0, 0, 2048) → 占空 50 %；setPin 4095/0 = 全开/全关，OUT0 接 MCU G0 读回 1/0。
export default {
  model: 'pca9685',
  library: { name: 'Adafruit PWM Servo Driver Library', version: '3.0.3', why: 'Adafruit PWM Servo Driver：库管理器 PCA9685 下载最多的库（16 路舵机板官方库）；依赖 BusIO' },
  libs: ['Adafruit PWM Servo Driver Library@3.0.3', BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'pca9685', pins: { ...i2c(p), out0: p.G0 } }),
  expect: { first: [121, 1, 0] },
  tol: [0, 0, 0],
  checks: () => [
    { device: 'part', path: 'frequencyHz', near: [25e6 / 4096 / 122, 0.001] },
    { device: 'part', path: 'duty0', near: [50, 0.001] },
    { device: 'part', path: 'sleeping', equals: false },
  ],
  duration: '4s',
};
