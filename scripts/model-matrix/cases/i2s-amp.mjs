export default {
  model: 'i2s-amp',
  library: { name: 'ESP_I2S（arduino-esp32 核心自带）', version: '3.3.12', why: 'MAX98357A 等 I2S 功放在 arduino-esp32 3.x 上的官方写法是核心自带的 ESP_I2S（I2SClass）；旧 driver/i2s.h 已被链接审计判为绕过' },
  libs: [],
  sketch: 'i2s_amp',
  boards: { uno: { skip: 'ATmega328P 没有 I2S 外设（引擎能力表 AVR 无 i2s），硬件做不到' } },
  device: (p) => ({ type: 'i2s-amp', pins: { bclk: p.G0, ws: p.G1, din: p.G2 } }),
  serial: ['^MM written 256'],
  // 16 kHz、16 位单声道写 256 个 ±1200 交替样本：峰值就是 1200（原始码值），采样率 16000
  checks: () => [{ device: 'part', path: 'rateHz', near: [16000, 1] }, { device: 'part', path: 'peak', equals: 1200 }, { device: 'part', path: 'samples', min: 256 }],
  duration: '3s',
};
