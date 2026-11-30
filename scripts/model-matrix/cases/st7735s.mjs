import { rgbFrameDiff } from '../lib/batch-d-util.mjs';
// ST7735S 绿标签：库 _colstart 2/_rowstart 1、MADCTL MX|MY|BGR（0xC8），132×162 显存里面板居中（物理偏移 2/1，对称所以镜像后不变）
const PIXELS = [[0,0,63488],[127,159,2016],[10,20,31],[11,20,31],[12,20,31],[13,20,31],[10,21,31],[11,21,31],[12,21,31],[13,21,31],[10,22,31],[11,22,31],[12,22,31],[13,22,31]];
export default {
  model: 'st7735s',
  library: { name: 'Adafruit ST7735 and ST7789 Library', version: '1.12.0', why: 'Adafruit ST7735 and ST7789 Library：ST7735S 模块（绿标签 / 1.8" 红板）同样用它的 initR(INITR_GREENTAB)' },
  libs: ["Adafruit ST7735 and ST7789 Library@1.12.0","Adafruit GFX Library@1.13.0","Adafruit BusIO@1.17.4"],
  sketch: 'tft_st7735s',
  device: (p) => ({ type: 'st7735s', pins: { mosi: p.MOSI, sck: p.SCK, dc: p.DC, cs: p.CS, rst: p.RST }, mount: 'flip-xy', ram: '132x162', xOffset: 2, yOffset: 1 }),
  serial: ['^MM drawn'],
  checks: () => [{ device: 'part', path: 'madctl', equals: 200 }, { device: 'part', path: 'sleep', equals: false }, { device: 'part', path: 'on', equals: false }],
  verify: (r) => [{ what: 'RGB565 frame (two corners + 4x3 blue rect, rest 0)', ...rgbFrameDiff(r.devices?.part?.state?.frame, PIXELS) }],
  duration: '6s',
};
