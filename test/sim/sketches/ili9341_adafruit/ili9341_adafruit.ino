// Real library: Adafruit_ILI9341 + Adafruit_GFX over hardware SPI.
// Draws an asymmetric L-shaped color block and asymmetric text "FL" in the top-left
// using default rotation 0 (MADCTL = 0x48: MX | BGR) so the simulator test verifies
// pixel-level left-to-right unmirrored framebuffer rendering without mount overrides.
#include <Adafruit_GFX.h>
#include <Adafruit_ILI9341.h>
#include <SPI.h>

#if defined(__AVR_ATmega2560__)
constexpr uint8_t TFT_CS = 53;
constexpr uint8_t TFT_DC = 49;
constexpr uint8_t TFT_RST = 48;
#else
constexpr uint8_t TFT_CS = 10;
constexpr uint8_t TFT_DC = 9;
constexpr uint8_t TFT_RST = 8;
#endif

Adafruit_ILI9341 tft(TFT_CS, TFT_DC, TFT_RST);

void setup() {
  Serial.begin(115200);
  tft.begin();
  tft.setRotation(0);
  tft.fillScreen(ILI9341_BLACK);

  // Asymmetric L-shape in the top-left corner:
  // vertical RED bar at x=10..13, y=10..29; horizontal GREEN foot extending RIGHT at x=10..25, y=26..29;
  // single BLUE origin marker at (10, 10).
  tft.fillRect(10, 10, 4, 20, ILI9341_RED);
  tft.fillRect(10, 26, 16, 4, ILI9341_GREEN);
  tft.drawPixel(10, 10, ILI9341_BLUE);

  // Asymmetric 5x7 glyphs "FL" at (16, 48), scale 2:
  // 'F' occupies x=16..25, y=48..61; 'L' occupies x=28..37, y=48..61.
  tft.setCursor(16, 48);
  tft.setTextSize(2);
  tft.setTextColor(ILI9341_WHITE);
  tft.print(F("FL"));

  Serial.println("ili9341-ok");
}

void loop() {}
