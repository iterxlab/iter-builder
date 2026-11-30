import { rgbFrameDiff } from '../lib/batch-d-util.mjs';
// Arduino_ILI9488_18bit rotation 0：MADCTL = MX|BGR（0x48）→ 面板 flip-x 安装；18 位像素取每色高位 → RGB565 原值。写配置 invertDisplay(true) = INVON（ips=false）。
// 总线按库示例的缺省选择：AVR 用 Arduino_HWSPI，ESP32 用 Arduino_ESP32SPI（create_default_Arduino_DataBus 在 ESP32 上给的就是它）。
const PIXELS = [[0, 0, 0xf800], [319, 479, 0x07e0], [10, 20, 0x001f], [11, 20, 0x001f], [12, 20, 0x001f], [13, 20, 0x001f], [10, 21, 0x001f], [11, 21, 0x001f], [12, 21, 0x001f], [13, 21, 0x001f], [10, 22, 0x001f], [11, 22, 0x001f], [12, 22, 0x001f], [13, 22, 0x001f]];
export default {
  model: 'ili9488',
  library: { name: 'GFX Library for Arduino', version: '1.6.9', why: 'moononournation Arduino_GFX：库管理器里 ILI9488（18 位 SPI）的主流库（Adafruit 没有 ILI9488 驱动；TFT_eSPI 绕过 HAL）' },
  libs: ['GFX Library for Arduino@1.6.9'],
  device: (p) => ({ type: 'ili9488', pins: { mosi: p.MOSI, sck: p.SCK, dc: p.DC, cs: p.CS, rst: p.RST }, mount: 'flip-x' }),
  serial: ['^MM drawn'],
  checks: () => [{ device: 'part', path: 'madctl', equals: 0x48 }, { device: 'part', path: 'sleep', equals: false }, { device: 'part', path: 'inverted', equals: true }],
  verify: (r) => [{ what: 'RGB565 frame (two corners + 4x3 blue rect, rest 0)', ...rgbFrameDiff(r.devices?.part?.state?.frame, PIXELS) }],
  duration: '8s',
};
