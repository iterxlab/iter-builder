import { rgbFrameDiff } from '../lib/batch-d-util.mjs';
// rotation 0 MADCTL = MX|BGR（0x48）→ 面板 flip-x 安装；写配置 invertDisplay(true) = INVON
const PIXELS = [[0,0,63488],[239,319,2016],[10,20,31],[11,20,31],[12,20,31],[13,20,31],[10,21,31],[11,21,31],[12,21,31],[13,21,31],[10,22,31],[11,22,31],[12,22,31],[13,22,31]];
export default {
  model: 'ili9341',
  library: { name: 'Adafruit ILI9341', version: '1.7.0', why: 'Adafruit ILI9341：库管理器 ILI9341 主流库（2.4"/2.8" SPI TFT 模块的通用示例 graphicstest）' },
  libs: ["Adafruit ILI9341@1.7.0","Adafruit GFX Library@1.13.0","Adafruit BusIO@1.17.4"],
  sketch: 'tft_ili9341',
  device: (p) => ({ type: 'ili9341', pins: { mosi: p.MOSI, sck: p.SCK, dc: p.DC, cs: p.CS, rst: p.RST }, mount: 'flip-x' }),
  serial: ['^MM drawn'],
  checks: () => [{ device: 'part', path: 'madctl', equals: 72 }, { device: 'part', path: 'sleep', equals: false }, { device: 'part', path: 'inverted', equals: true }],
  verify: (r) => [{ what: 'RGB565 frame (two corners + 4x3 blue rect, rest 0)', ...rgbFrameDiff(r.devices?.part?.state?.frame, PIXELS) }],
  duration: '6s',
};
