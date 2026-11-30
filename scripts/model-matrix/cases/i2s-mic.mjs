export default {
  model: 'i2s-mic',
  sketch: 'i2s_mic',
  library: { name: 'ESP_I2S（arduino-esp32 平台自带）', version: '平台自带 3.3.12', why: 'INMP441 等 I2S 麦克风在 ESP32 上的标准写法：平台自带 ESP_I2S（examples/Record_to_WAV），没有更主流的第三方库' },
  libs: [],
  boards: { uno: { skip: 'ATmega328P 没有 I2S 外设（引擎能力缺 i2s），ESP_I2S 只在 ESP32 上有；物理上做不到' } },
  device: (p) => ({ type: 'i2s-mic', pins: { bclk: p.G0, ws: p.G1, dout: p.G2 }, channel: 'left', bits: 16 }),
  stimuli: () => [{ at: 0, device: 'part', action: 'samples', data: [321, -654, 1000, -1000] }],
  steps: [{ on: '^MM first', send: { action: 'samples', data: [12345, -23456] } }],
  // 16 位单声道，读回的样本与注入的逐个相同
  expect: { first: [321, -654, 1000, -1000], second: [12345, -23456] },
  tol: [0],
  duration: '4s',
};
