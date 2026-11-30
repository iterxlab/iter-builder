/**
 * [INPUT]: 依赖 Adafruit GFX Library 与 Adafruit SSD1306 的公开头文件（BSD）、U8g2 的 C 接口 clib/u8g2.h（BSD-2-Clause）；
 *          包含方先定义 CHUNK_BYTES 与帧类 Frame（Frame(op).u8/u16/u32/bytes 链式写入，析构时整帧送达主机），送达方式由各家族替身自定。
 * [OUTPUT]: 对外提供 Adafruit_GFX::write/fillRect/fillScreen、Adafruit_SSD1306 begin/display/clearDisplay、U8g2 DrawGlyph/DrawStr/DrawUTF8/DrawBox/清屏/刷新入口的 __wrap_* 符号，
 *           执行原函数后上报屏上文字（[ ] C Y K X 帧）；surfaceKey、TEXT_LIB_*、BRACKET_* 供包含方的其他文字入口（TFT_eSPI）共用。
 * [POS]: sim/firmware 的家族无关文字接管；ESP32 族替身（UART0 行协议）与 RP2040 替身（BKPT 通道）各自包含一次，帧格式与主机侧 world/text-frames.mjs 一一对应。
 *        只有固件用到这些库时，构建的 include 路径里才有它们的头文件（替身与 sketch 共用同一组 include）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
#pragma once
#include <stdint.h>
#include <string.h>
#if __has_include(<Adafruit_GFX.h>)
#include <Adafruit_GFX.h>
#define ITERB_SIM_GFX 1
#endif
#if __has_include(<Adafruit_SSD1306.h>)
#define ITERB_SIM_SSD1306 1
#endif
#if __has_include(<U8g2lib.h>)
#include <clib/u8g2.h>
#define ITERB_SIM_U8G2 1
#endif

/* ---------------- 屏上文字：图形库的文字入口照常执行，执行后把“文字 + 坐标 + 字号”报给主机；不改变任何绘制行为 ----------------
 *  括号：调用前 '[' 对象、调用后 ']'（或文字帧本身），主机看括号里哪个设备收到了总线流量，就知道这个对象画在哪块屏上。
 *  直接绘制的驱动（Adafruit ST77xx 等）在写字时就有 SPI 流量；带缓冲的驱动（SSD1306、U8g2）在 begin/display/SendBuffer/NextPage 时才有。
 *  --wrap 只换未定义引用：子类的虚表在子类自己的翻译单元里引用 Adafruit_GFX::write，所以 print() 经虚表走到这里；
 *  GFXcanvas 的虚表和 Adafruit_GFX::write 在同一个翻译单元里，截不到（链接审计报 gfx-canvas）。 */
static inline uint32_t surfaceKey(const void *self) { return (uint32_t)(uintptr_t)self; }
static const uint8_t TEXT_LIB_GFX = 0, TEXT_LIB_U8G2 = 1, TEXT_LIB_TFT_ESPI = 2;
static const uint8_t BRACKET_FLUSH = 1, BRACKET_BEGIN_BUFFERED = 2;

#if defined(ITERB_SIM_GFX)
/* 字号与字体是 Adafruit_GFX 的 protected 成员：经派生类取成员指针读取（合法访问，不实例化） */
struct IterbGfxPeek : Adafruit_GFX {
  static uint8_t sizeX(const Adafruit_GFX *g) { return g->*(&IterbGfxPeek::textsize_x); }
  static uint8_t sizeY(const Adafruit_GFX *g) { return g->*(&IterbGfxPeek::textsize_y); }
  static const GFXfont *font(const Adafruit_GFX *g) { return g->*(&IterbGfxPeek::gfxFont); }
  static uint16_t color(const Adafruit_GFX *g) { return g->*(&IterbGfxPeek::textcolor); }
};
#endif

extern "C" {
#if defined(ITERB_SIM_GFX)
static bool gfxWriting = false;  // 画字内部（带背景色的放大字逐块 fillRect）不报擦除：那是字形自身
size_t __real__ZN12Adafruit_GFX5writeEh(Adafruit_GFX *self, uint8_t c);
size_t __wrap__ZN12Adafruit_GFX5writeEh(Adafruit_GFX *self, uint8_t c) {
  int16_t x0 = self->getCursorX(), y0 = self->getCursorY();
  Frame('[').u32(surfaceKey(self));
  gfxWriting = true;
  size_t n = __real__ZN12Adafruit_GFX5writeEh(self, c);
  gfxWriting = false;
  const GFXfont *font = IterbGfxPeek::font(self);
  /* 行高：经典字体 8 像素，自定义字体是 yAdvance；纵向放大倍数由主机乘 */
  uint8_t lineHeight = font ? pgm_read_byte(&font->yAdvance) : 8;
  Frame('C').u32(surfaceKey(self)).u8(c).u16(x0).u16(y0).u16(self->getCursorX()).u16(self->getCursorY())
    .u8(IterbGfxPeek::sizeX(self)).u8(IterbGfxPeek::sizeY(self)).u8(lineHeight).u8(font ? 1 : 0).u16(IterbGfxPeek::color(self));
  return n;
}
/* 实心矩形盖住已画文字：报矩形与颜色，主机按覆盖面积判定文字是否仍可见（单色缓冲屏的 INVERSE=2 由主机识别为反色，不算擦除） */
static void gfxErase(const void *self, int16_t x, int16_t y, int16_t w, int16_t h, uint16_t color) {
  if (gfxWriting) return;
  Frame('X').u32(surfaceKey(self)).u8(TEXT_LIB_GFX).u16((uint16_t)x).u16((uint16_t)y).u16((uint16_t)w).u16((uint16_t)h).u16(color);
}
void __real__ZN12Adafruit_GFX8fillRectEsssst(Adafruit_GFX *self, int16_t x, int16_t y, int16_t w, int16_t h, uint16_t color);
void __wrap__ZN12Adafruit_GFX8fillRectEsssst(Adafruit_GFX *self, int16_t x, int16_t y, int16_t w, int16_t h, uint16_t color) {
  __real__ZN12Adafruit_GFX8fillRectEsssst(self, x, y, w, h, color);
  gfxErase(self, x, y, w, h, color);
}
void __real__ZN15Adafruit_SPITFT8fillRectEsssst(void *self, int16_t x, int16_t y, int16_t w, int16_t h, uint16_t color);
void __wrap__ZN15Adafruit_SPITFT8fillRectEsssst(void *self, int16_t x, int16_t y, int16_t w, int16_t h, uint16_t color) {
  __real__ZN15Adafruit_SPITFT8fillRectEsssst(self, x, y, w, h, color);
  gfxErase(self, x, y, w, h, color);
}
void __real__ZN12Adafruit_GFX10fillScreenEt(Adafruit_GFX *self, uint16_t color);
void __wrap__ZN12Adafruit_GFX10fillScreenEt(Adafruit_GFX *self, uint16_t color) {
  __real__ZN12Adafruit_GFX10fillScreenEt(self, color);
  Frame('K').u32(surfaceKey(self)).u8(TEXT_LIB_GFX);
}
#endif

#if defined(ITERB_SIM_SSD1306)
/* Adafruit SSD1306：带缓冲。begin 里的初始化流量确定归属并标为缓冲面，display() 是刷新，clearDisplay() 清缓冲 */
bool __real__ZN16Adafruit_SSD13065beginEhhbb(void *self, uint8_t vcs, uint8_t addr, bool reset, bool periphBegin);
bool __wrap__ZN16Adafruit_SSD13065beginEhhbb(void *self, uint8_t vcs, uint8_t addr, bool reset, bool periphBegin) {
  Frame('[').u32(surfaceKey(self));
  bool ok = __real__ZN16Adafruit_SSD13065beginEhhbb(self, vcs, addr, reset, periphBegin);
  Frame(']').u32(surfaceKey(self)).u8(BRACKET_BEGIN_BUFFERED).u8(TEXT_LIB_GFX);
  return ok;
}
void __real__ZN16Adafruit_SSD13067displayEv(void *self);
void __wrap__ZN16Adafruit_SSD13067displayEv(void *self) {
  Frame('[').u32(surfaceKey(self));
  __real__ZN16Adafruit_SSD13067displayEv(self);
  Frame(']').u32(surfaceKey(self)).u8(BRACKET_FLUSH).u8(TEXT_LIB_GFX);
}
void __real__ZN16Adafruit_SSD130612clearDisplayEv(void *self);
void __wrap__ZN16Adafruit_SSD130612clearDisplayEv(void *self) {
  __real__ZN16Adafruit_SSD130612clearDisplayEv(self);
  Frame('K').u32(surfaceKey(self)).u8(TEXT_LIB_GFX);
}
#endif

#if defined(ITERB_SIM_U8G2)
/* 字体锚点的参考函数在 u8g2_font.c 里是公开符号，头文件没有声明 */
u8g2_uint_t u8g2_font_calc_vref_font(u8g2_t *u8g2);
u8g2_uint_t u8g2_font_calc_vref_top(u8g2_t *u8g2);
u8g2_uint_t u8g2_font_calc_vref_bottom(u8g2_t *u8g2);
u8g2_uint_t u8g2_font_calc_vref_center(u8g2_t *u8g2);
/* U8g2：字号是当前字体的最大字高（max_char_height）与基线上方高度（ascent），X2 版本放大 2 倍；锚点看 font_calc_vref 指向哪个参考函数 */
static uint8_t u8g2Anchor(const u8g2_t *u) {
  if (u->font_calc_vref == u8g2_font_calc_vref_font) return 0;
  if (u->font_calc_vref == u8g2_font_calc_vref_top) return 1;
  if (u->font_calc_vref == u8g2_font_calc_vref_bottom) return 2;
  if (u->font_calc_vref == u8g2_font_calc_vref_center) return 3;
  return 255;
}
static uint8_t u8g2Dir(const u8g2_t *u) {
#ifdef U8G2_WITH_FONT_ROTATION
  return u->font_decode.dir;
#else
  (void)u; return 0;
#endif
}
static const uint8_t U8G2_GLYPH = 0, U8G2_LATIN1 = 1, U8G2_UTF8 = 2;
static void u8g2Report(u8g2_t *u, uint8_t kind, uint8_t scale, u8g2_uint_t x, u8g2_uint_t y, u8g2_uint_t width, const void *data, size_t n) {
  if (!u->font) return;
  Frame f('Y');
  f.u32(surfaceKey(u)).u8(kind).u8(scale).u16(x).u16(y).u16(width)
    .u8((uint8_t)u->font_info.max_char_height).u8((uint8_t)u->font_ref_ascent).u8((uint8_t)u->font_ref_descent).u8(u8g2Anchor(u)).u8(u8g2Dir(u))
    .u8(u->draw_color).bytes(data, n < CHUNK_BYTES ? n : CHUNK_BYTES);
}
static u8g2_uint_t u8g2Glyph(u8g2_uint_t (*real)(u8g2_t *, u8g2_uint_t, u8g2_uint_t, uint16_t), uint8_t scale, u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, uint16_t e) {
  Frame('[').u32(surfaceKey(u));
  u8g2_uint_t w = real(u, x, y, e);
  uint8_t code[2] = {(uint8_t)e, (uint8_t)(e >> 8)};
  u8g2Report(u, U8G2_GLYPH, scale, x, y, w, code, 2);
  return w;
}
static u8g2_uint_t u8g2String(u8g2_uint_t (*real)(u8g2_t *, u8g2_uint_t, u8g2_uint_t, const char *), uint8_t kind, uint8_t scale, u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, const char *s) {
  Frame('[').u32(surfaceKey(u));
  u8g2_uint_t w = real(u, x, y, s);
  u8g2Report(u, kind, scale, x, y, w, s, strlen(s));
  return w;
}
static void u8g2Flush(void (*real)(u8g2_t *), u8g2_t *u) {
  Frame('[').u32(surfaceKey(u));
  real(u);
  Frame(']').u32(surfaceKey(u)).u8(BRACKET_FLUSH).u8(TEXT_LIB_U8G2);
}
u8g2_uint_t __real_u8g2_DrawGlyph(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, uint16_t e);
u8g2_uint_t __real_u8g2_DrawGlyphX2(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, uint16_t e);
u8g2_uint_t __real_u8g2_DrawStr(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, const char *s);
u8g2_uint_t __real_u8g2_DrawStrX2(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, const char *s);
u8g2_uint_t __real_u8g2_DrawUTF8(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, const char *s);
u8g2_uint_t __real_u8g2_DrawUTF8X2(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, const char *s);
u8g2_uint_t __wrap_u8g2_DrawGlyph(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, uint16_t e) { return u8g2Glyph(__real_u8g2_DrawGlyph, 1, u, x, y, e); }
u8g2_uint_t __wrap_u8g2_DrawGlyphX2(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, uint16_t e) { return u8g2Glyph(__real_u8g2_DrawGlyphX2, 2, u, x, y, e); }
u8g2_uint_t __wrap_u8g2_DrawStr(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, const char *s) { return u8g2String(__real_u8g2_DrawStr, U8G2_LATIN1, 1, u, x, y, s); }
u8g2_uint_t __wrap_u8g2_DrawStrX2(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, const char *s) { return u8g2String(__real_u8g2_DrawStrX2, U8G2_LATIN1, 2, u, x, y, s); }
u8g2_uint_t __wrap_u8g2_DrawUTF8(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, const char *s) { return u8g2String(__real_u8g2_DrawUTF8, U8G2_UTF8, 1, u, x, y, s); }
u8g2_uint_t __wrap_u8g2_DrawUTF8X2(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, const char *s) { return u8g2String(__real_u8g2_DrawUTF8X2, U8G2_UTF8, 2, u, x, y, s); }
/* 缓冲：ClearBuffer 清缓冲；FirstPage 开始一幅新画面（页模式下每页重画同样的字，主机按位置去重）；SendBuffer/NextPage/UpdateDisplay(Area) 是刷新 */
void __real_u8g2_ClearBuffer(u8g2_t *u);
void __real_u8g2_FirstPage(u8g2_t *u);
uint8_t __real_u8g2_NextPage(u8g2_t *u);
void __real_u8g2_SendBuffer(u8g2_t *u);
void __real_u8g2_UpdateDisplay(u8g2_t *u);
void __real_u8g2_UpdateDisplayArea(u8g2_t *u, uint8_t tx, uint8_t ty, uint8_t tw, uint8_t th);
void __real_u8g2_DrawBox(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, u8g2_uint_t w, u8g2_uint_t h);
/* 实心框盖住已画文字（draw_color 2 是 XOR，字仍可辨，不报） */
void __wrap_u8g2_DrawBox(u8g2_t *u, u8g2_uint_t x, u8g2_uint_t y, u8g2_uint_t w, u8g2_uint_t h) {
  __real_u8g2_DrawBox(u, x, y, w, h);
  if (u->draw_color != 2) Frame('X').u32(surfaceKey(u)).u8(TEXT_LIB_U8G2).u16(x).u16(y).u16(w).u16(h).u16(u->draw_color);
}
void __wrap_u8g2_ClearBuffer(u8g2_t *u) { __real_u8g2_ClearBuffer(u); Frame('K').u32(surfaceKey(u)).u8(TEXT_LIB_U8G2); }
void __wrap_u8g2_FirstPage(u8g2_t *u) { __real_u8g2_FirstPage(u); Frame('K').u32(surfaceKey(u)).u8(TEXT_LIB_U8G2); }
uint8_t __wrap_u8g2_NextPage(u8g2_t *u) {
  Frame('[').u32(surfaceKey(u));
  uint8_t more = __real_u8g2_NextPage(u);
  Frame(']').u32(surfaceKey(u)).u8(BRACKET_FLUSH).u8(TEXT_LIB_U8G2);
  return more;
}
void __wrap_u8g2_SendBuffer(u8g2_t *u) { u8g2Flush(__real_u8g2_SendBuffer, u); }
void __wrap_u8g2_UpdateDisplay(u8g2_t *u) { u8g2Flush(__real_u8g2_UpdateDisplay, u); }
void __wrap_u8g2_UpdateDisplayArea(u8g2_t *u, uint8_t tx, uint8_t ty, uint8_t tw, uint8_t th) {
  Frame('[').u32(surfaceKey(u));
  __real_u8g2_UpdateDisplayArea(u, tx, ty, tw, th);
  Frame(']').u32(surfaceKey(u)).u8(BRACKET_FLUSH).u8(TEXT_LIB_U8G2);
}
#endif
}  // extern "C"
