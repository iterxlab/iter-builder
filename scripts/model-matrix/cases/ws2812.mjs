export default {
  model: 'ws2812',
  library: { name: 'Adafruit NeoPixel', version: '1.15.5', why: 'Adafruit NeoPixel：库管理器 WS2812/NeoPixel 下载量最高的两个库之一（另一个 FastLED 在 RISC-V ESP32 上 3.10.8 不能编译，见 README），UNO/ESP32 通用' },
  libs: ['Adafruit NeoPixel@1.15.5'],
  device: (p) => ({ type: 'ws2812', pins: { din: p.G0 }, count: 8 }),
  serial: ['^MM shown 1', '^MM shown 2'],
  // 不调 setBrightness：颜色原值上线（GRB 顺序由模型按 order 还原成 [r,g,b]）
  checks: () => [{ device: 'part', path: 'pixels', equals: [[255, 0, 0], [0, 255, 0], [10, 20, 30], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 255]] },
    { device: 'part', path: 'frames', min: 2 }, { device: 'part', path: 'errors', equals: 0 }],
  duration: '3s',
};
