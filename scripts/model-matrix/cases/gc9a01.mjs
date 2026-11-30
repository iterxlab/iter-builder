import { rgbFrameDiff } from '../lib/batch-d-util.mjs';
// rotation 0 MADCTL = MX|BGR（0x48）；初始化序列带 INVON，写配置 invertDisplay(false) = INVOFF
const PIXELS = [[0,0,63488],[239,239,2016],[10,20,31],[11,20,31],[12,20,31],[13,20,31],[10,21,31],[11,21,31],[12,21,31],[13,21,31],[10,22,31],[11,22,31],[12,22,31],[13,22,31]];
export default {
  model: 'gc9a01',
  library: { name: 'Adafruit GC9A01A', version: '1.2.0', why: 'Adafruit GC9A01A：库管理器里 GC9A01 圆屏的 Adafruit GFX 体系主流库（另一主流 TFT_eSPI 绕过 HAL）' },
  libs: ["Adafruit GC9A01A@1.2.0","Adafruit GFX Library@1.13.0","Adafruit BusIO@1.17.4"],
  sketch: 'tft_gc9a01',
  device: (p) => ({ type: 'gc9a01', pins: { mosi: p.MOSI, sck: p.SCK, dc: p.DC, cs: p.CS, rst: p.RST }, mount: 'flip-x' }),
  serial: ['^MM drawn'],
  checks: () => [{ device: 'part', path: 'madctl', equals: 72 }, { device: 'part', path: 'sleep', equals: false }, { device: 'part', path: 'inverted', equals: false }],
  verify: (r) => [{ what: 'RGB565 frame (two corners + 4x3 blue rect, rest 0)', ...rgbFrameDiff(r.devices?.part?.state?.frame, PIXELS) }],
  duration: '6s',
};
