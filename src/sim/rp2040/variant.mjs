/**
 * [INPUT]: 依赖 node:url 定位随包的固件替身。
 * [OUTPUT]: 对外提供 RP2040_TEXT_BREAK（文字帧的 BKPT 立即数）、RP2040_WRAPPED（--wrap 清单）、rp2040SimVariant(arch) → {extraSources, properties}。
 * [POS]: sim/rp2040 的构建变体；只接管屏上文字的库入口（Adafruit GFX、SSD1306、U8g2）与 pico-sdk 的 panic()，外设由 rp2040js 的芯片模型真实承载，不需要 HAL 替身。
 *        替身是独立翻译单元，经 build 的 extraSources 编入，属性进入构建目录身份，因此与普通构建互不干扰。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fileURLToPath } from 'node:url';

/** 替身每一帧执行的 BKPT 立即数；引擎只认这一个，其他断点照旧交给 rp2040js。 */
export const RP2040_TEXT_BREAK = 0x5a;

/* C++ 修饰名来自 Adafruit GFX Library 与 Adafruit SSD1306 的公开方法（Itanium C++ ABI，ARM 上与 Xtensa/RISC-V 相同：int16_t = s、uint16_t = t、uint8_t = h），U8g2 是 C 接口 */
export const RP2040_WRAPPED = [
  /* pico-sdk panic()：消息作为 '!' 帧报给主机后原样 panic */
  'panic',
  '_ZN12Adafruit_GFX5writeEh', '_ZN12Adafruit_GFX10fillScreenEt',
  '_ZN12Adafruit_GFX8fillRectEsssst', '_ZN15Adafruit_SPITFT8fillRectEsssst', 'u8g2_DrawBox',
  '_ZN16Adafruit_SSD13065beginEhhbb', '_ZN16Adafruit_SSD13067displayEv', '_ZN16Adafruit_SSD130612clearDisplayEv',
  'u8g2_DrawGlyph', 'u8g2_DrawGlyphX2', 'u8g2_DrawStr', 'u8g2_DrawStrX2', 'u8g2_DrawUTF8', 'u8g2_DrawUTF8X2',
  'u8g2_ClearBuffer', 'u8g2_FirstPage', 'u8g2_NextPage', 'u8g2_SendBuffer', 'u8g2_UpdateDisplay', 'u8g2_UpdateDisplayArea',
];

/** arduino-pico（rp2040 架构）才有这个变体；其余架构返回空，构建不变。 */
export function rp2040SimVariant(arch) {
  if (arch !== 'rp2040') return {};
  return {
    extraSources: [fileURLToPath(new URL('./firmware/rp2040_shim.cpp', import.meta.url))],
    properties: [`compiler.c.elf.extra_flags=${RP2040_WRAPPED.map((name) => `-Wl,--wrap=${name}`).join(' ')}`],
  };
}
