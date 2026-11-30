import { monoVerify } from '../lib/batch-d-mono.mjs';
export default {
  model: 'sh1106-spi',
  library: { name: 'Adafruit SH110X', version: '2.1.15', why: 'Adafruit SH110X：库管理器里 SH1106 专用的主流库（Adafruit GFX 体系；另一条主流是 U8g2，已有 e3 用例覆盖），1.3" SH1106 模块教程常用' },
  libs: ['Adafruit SH110X@2.1.15', 'Adafruit GFX Library@1.13.0', 'Adafruit BusIO@1.17.4'],
  sketch: 'sh1106_spi',

  // 库对 132 列显存用 2 列偏移（_page_start_offset = 2），模型的 128 列帧应与逻辑坐标一致
  device: (p) => ({ type: 'sh1106-spi', pins: { mosi: p.MOSI, sck: p.SCK, dc: p.DC, cs: p.CS, rst: p.RST } }),
  serial: ['^MM drawn'],
  checks: () => [{ device: 'part', path: 'on', equals: true }, { device: 'part', path: 'inverted', equals: true }],
  verify: monoVerify,
  duration: '4s',
};
