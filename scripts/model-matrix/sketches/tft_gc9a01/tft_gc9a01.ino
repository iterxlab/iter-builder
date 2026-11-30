// model-matrix: Adafruit GC9A01A 1.2.0 — graphicstest core calls (Adafruit_GC9A01A, hardware SPI, rotation 0).
#include "mm_pins.h"
#include <SPI.h>
#include <Adafruit_GFX.h>
#include <Adafruit_GC9A01A.h>
Adafruit_GC9A01A tft(MM_CS, MM_DC, MM_RST);
void setup() {
  MM_BEGIN();
  tft.begin();
  tft.drawPixel(0, 0, 0xF800);
  tft.drawPixel(tft.width() - 1, tft.height() - 1, 0x07E0);
  tft.fillRect(10, 20, 4, 3, 0x001F);
  delay(30);
  Serial.println("MM drawn");
  tft.invertDisplay(false);
  delay(30);
  MM_DONE();
}
void loop() {}
