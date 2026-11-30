import { rgbFrameDiff } from '../lib/batch-d-util.mjs';
// INITR_BLACKTAB rotation 0：MADCTL 0xC0、无偏移；写配置 enableDisplay(false)
const PIXELS = [[0,0,63488],[127,159,2016],[10,20,31],[11,20,31],[12,20,31],[13,20,31],[10,21,31],[11,21,31],[12,21,31],[13,21,31],[10,22,31],[11,22,31],[12,22,31],[13,22,31]];
export default {
  model: 'st7735',
  library: { name: 'Adafruit ST7735 and ST7789 Library', version: '1.12.0', why: 'Adafruit ST7735 and ST7789 Library：库管理器 ST7735 主流库，1.8" 黑标签 ST7735 模块的通用示例（graphicstest）' },
  libs: ["Adafruit ST7735 and ST7789 Library@1.12.0","Adafruit GFX Library@1.13.0","Adafruit BusIO@1.17.4"],
  sketch: 'tft_st7735',
  device: (p) => ({ type: 'st7735', pins: { mosi: p.MOSI, sck: p.SCK, dc: p.DC, cs: p.CS, rst: p.RST }, mount: 'flip-xy' }),
  serial: ['^MM drawn'],
  checks: () => [{ device: 'part', path: 'madctl', equals: 192 }, { device: 'part', path: 'sleep', equals: false }, { device: 'part', path: 'on', equals: false }],
  verify: (r) => [{ what: 'RGB565 frame (two corners + 4x3 blue rect, rest 0)', ...rgbFrameDiff(r.devices?.part?.state?.frame, PIXELS) }],
  duration: '6s',
};
