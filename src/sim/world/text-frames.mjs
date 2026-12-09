/**
 * [INPUT]: 依赖 McuPort 的总线活动括号（watchActivity/endActivity）与文字层 port.text（./text 的 TextScreens）。
 * [OUTPUT]: 对外提供 textFrameOps(port) → 操作码表 {'[', ']', C, E, Y, K, X}：每项收一帧载荷（Buffer，不含操作码），翻译成 port.text 上的文字事实。
 * [POS]: sim/world 的文字帧解码；与引擎和送达方式无关。帧由固件替身的文字接管（sim/firmware/iterb_text_hooks.h、ESP 替身的 TFT_eSPI 段）产生，
 *        ESP32 族经 UART0 行协议（esp/hostlink 把十六进制还原成字节）、RP2040 经 BKPT 通道（engines/rp2040 直接读固件内存）送到这里，载荷逐字节相同。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 文字帧里的库编号与 U8g2 字体锚点（font_calc_vref 指向的函数：基线 / 顶 / 底 / 中） */
const TEXT_LIBS = ['adafruit-gfx', 'u8g2', 'tft-espi'];
const TFT_ANCHORS = ['top-left', 'baseline'];
const U8G2_ANCHORS = ['baseline', 'top', 'bottom', 'center'];
const U8G2_KINDS = { 0: 'glyph', 1: 'latin1', 2: 'utf8' };
const CHAR_LUT = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i));
const u32le = (p, o) => (p[o] | (p[o + 1] << 8) | (p[o + 2] << 16) | (p[o + 3] << 24)) >>> 0;
const u16le = (p, o) => p[o] | (p[o + 1] << 8);
const i16le = (p, o) => ((p[o] | (p[o + 1] << 8)) << 16) >> 16;
const i8 = (p, o) => (p[o] << 24) >> 24;
const codepoint = (cp) => (cp < 256 ? CHAR_LUT[cp] : String.fromCodePoint(cp));

export function textFrameOps(port) {
  /* 文字：括号结束时，括号里收到总线流量的设备就是这块绘图面的屏 */
  const closeBracket = (key, library) => port.text.bind(key, library, port.endActivity(key));
  /* Adafruit_GFX::write：替身给出调用前后的光标；光标换了行说明自动换行（字画在行首）或是换行符 */
  const gfxChar = (p) => {
    const key = u32le(p, 0); const ch = p[4];
    closeBracket(key, 'adafruit-gfx');
    if (ch === 0x0a) return port.text.newline(key, 'adafruit-gfx');
    const x0 = i16le(p, 5); const y0 = i16le(p, 7); const x1 = i16le(p, 9); const y1 = i16le(p, 11);
    const wrapped = y1 !== y0;
    const width = wrapped ? x1 : x1 - x0;
    if (ch === 0x0d || width <= 0) return;
    const sx = p[13]; const sy = p[14]; const lineHeight = p[15]; const custom = p[16];
    port.text.glyph(key, 'adafruit-gfx', {
      text: CHAR_LUT[ch], x: wrapped ? 0 : x0, y: wrapped ? y1 : y0, width, height: lineHeight * sy, scale: [sx, sy], anchor: custom ? 'baseline' : 'top-left', color: u16le(p, 17),
    });
  };
  /* U8g2：字形（print 与 drawGlyph）逐个拼接，DrawStr / DrawUTF8 一次一串；坐标是库的参考点，锚点随 SetFontPos* */
  const u8g2Text = (p) => {
    const key = u32le(p, 0); const kind = U8G2_KINDS[p[4]]; const scale = p[5];
    closeBracket(key, 'u8g2');
    const dir = p[16];
    if (kind === 'glyph') {
      const g = {
        text: codepoint(u16le(p, 18)),
        x: i16le(p, 6), y: i16le(p, 8), width: u16le(p, 10), height: p[12] * scale, scale: [scale, scale],
        anchor: U8G2_ANCHORS[p[15]] ?? 'baseline', ascent: i8(p, 13) * scale, color: p[17],
      };
      if (dir) g.dir = dir;
      return port.text.glyph(key, 'u8g2', g);
    }
    const text = p.toString(kind === 'utf8' ? 'utf8' : 'latin1', 18);
    if (!text) return;
    const g = {
      text,
      x: i16le(p, 6), y: i16le(p, 8), width: u16le(p, 10), height: p[12] * scale, scale: [scale, scale],
      anchor: U8G2_ANCHORS[p[15]] ?? 'baseline', ascent: i8(p, 13) * scale, color: p[17],
    };
    if (dir) g.dir = dir;
    port.text.string(key, 'u8g2', g);
  };
  /* TFT_eSPI：替身在库的画字虚函数执行后给出一个字（码点、屏幕坐标、宽高、倍数、锚点、颜色），宽高已按字体算好 */
  const tftChar = (p) => {
    const key = u32le(p, 0);
    closeBracket(key, 'tft-espi');
    const scale = p[14];
    port.text.glyph(key, 'tft-espi', {
      text: codepoint(u16le(p, 4)), x: i16le(p, 6), y: i16le(p, 8), width: u16le(p, 10), height: u16le(p, 12),
      scale: [scale, scale], anchor: TFT_ANCHORS[p[15]], color: u16le(p, 16),
    });
  };
  const BRACKET_ENDS = {
    1: (key, library) => port.text.flush(key, library),
    2: (key, library) => port.text.markBuffered(key, library),
  };
  return {
    '[': (p) => port.watchActivity(u32le(p, 0)),
    ']': (p) => { const key = u32le(p, 0); const library = TEXT_LIBS[p[5]]; closeBracket(key, library); BRACKET_ENDS[p[4]]?.(key, library); },
    C: gfxChar,
    E: tftChar,
    Y: u8g2Text,
    K: (p) => port.text.clear(u32le(p, 0), TEXT_LIBS[p[4]]),
    X: (p) => port.text.erase(u32le(p, 0), TEXT_LIBS[p[4]], { x: i16le(p, 5), y: i16le(p, 7), w: i16le(p, 9), h: i16le(p, 11) }, u16le(p, 13)),
  };
}
