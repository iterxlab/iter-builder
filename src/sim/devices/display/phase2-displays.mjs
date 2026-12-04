/**
 * [INPUT]: 依赖同目录 dcs.mjs、ili9225.mjs、oled-ext.mjs、epaper-ext.mjs、mono-lcd.mjs。
 * [OUTPUT]: 统一导出 Phase 2C 全部新增显示器设备定义（12 款：st7796s、ili9225、ssd1327、ssd1327Spi、ssd1331、ssd1322、ch1115、ch1115Spi、uc8151、jd79667、st7920、uc1701）及汇总数组 PHASE2_DISPLAYS。
 * [POS]: sim/devices/display 的 Phase 2C 汇总出口，供注册表按需统一接入而不直接改动 index.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { st7796s } from './dcs.mjs';
import { EPAPER_EXT_DEVICES, jd79667, uc8151 } from './epaper-ext.mjs';
import { ili9225 } from './ili9225.mjs';
import { MONO_LCD_DEVICES, st7920, uc1701 } from './mono-lcd.mjs';
import { OLED_EXT_DEVICES, ch1115, ch1115Spi, ssd1322, ssd1327, ssd1327Spi, ssd1331 } from './oled-ext.mjs';

export {
  st7796s,
  ili9225,
  ssd1327,
  ssd1327Spi,
  ssd1331,
  ssd1322,
  ch1115,
  ch1115Spi,
  uc8151,
  jd79667,
  st7920,
  uc1701,
};

export const PHASE2_DISPLAYS = [
  st7796s,
  ili9225,
  ...OLED_EXT_DEVICES,
  ...EPAPER_EXT_DEVICES,
  ...MONO_LCD_DEVICES,
];
