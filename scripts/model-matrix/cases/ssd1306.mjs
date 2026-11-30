import { monoFrom, monoRect, monoDiff } from '../lib/frames.mjs';

const POINTS = [[0, 0], [127, 0], [0, 63], [127, 63], ...monoRect(10, 10, 8, 4)];
export default {
  model: 'ssd1306',
  library: { name: 'Adafruit SSD1306', version: '2.5.17', why: 'Adafruit SSD1306：库管理器 SSD1306 下载量最高（与 U8g2 并列主流），0.96" OLED 模块官方示例用它' },
  libs: ['Adafruit SSD1306@2.5.17', 'Adafruit GFX Library@1.13.0', 'Adafruit BusIO@1.17.4'],
  monitor: 'i2c',
  device: (p) => ({ type: 'ssd1306', pins: { sda: p.SDA, scl: p.SCL } }),
  serial: ['^MM drawn'],
  // 写配置：invertDisplay(true) 之后面板反相、显示开着
  checks: () => [{ device: 'part', path: 'on', equals: true }, { device: 'part', path: 'inverted', equals: true }],
  verify: (r) => {
    const f = r.devices?.part?.state?.frame;
    return [{ what: 'frame pixels (corners + 8x4 rect)', ...monoDiff(f, monoFrom(POINTS, 128, 64)) }];
  },
  duration: '4s',
};
