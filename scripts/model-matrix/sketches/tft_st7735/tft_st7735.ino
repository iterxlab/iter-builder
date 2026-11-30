// model-matrix: Adafruit ST7735 and ST7789 Library 1.12.0 — graphicstest core calls (Adafruit_ST7735, hardware SPI, rotation 0).
#include "mm_pins.h"
#include <SPI.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>
Adafruit_ST7735 tft(MM_CS, MM_DC, MM_RST);
void setup() {
  MM_BEGIN();
  tft.initR(INITR_BLACKTAB);
  tft.drawPixel(0, 0, 0xF800);
  tft.drawPixel(tft.width() - 1, tft.height() - 1, 0x07E0);
  tft.fillRect(10, 20, 4, 3, 0x001F);
  delay(30);
  Serial.println("MM drawn");
  tft.enableDisplay(false);
  delay(30);
  MM_DONE();
}
void loop() {}
