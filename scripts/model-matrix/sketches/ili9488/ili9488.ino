// model-matrix: GFX Library for Arduino 1.6.9 — Arduino_ILI9488_18bit with the library's default SPI bus per platform.
#include "mm_pins.h"
#include <Arduino_GFX_Library.h>
#if defined(ARDUINO_ARCH_ESP32)
Arduino_DataBus *bus = new Arduino_ESP32SPI(MM_DC, MM_CS, SCK, MOSI, MISO);
#else
Arduino_DataBus *bus = new Arduino_HWSPI(MM_DC, MM_CS);
#endif
Arduino_GFX *gfx = new Arduino_ILI9488_18bit(bus, MM_RST, 0, false);
void setup() {
  MM_BEGIN();
  if (!gfx->begin()) { MM_FAIL("begin"); return; }
  gfx->drawPixel(0, 0, 0xF800);
  gfx->drawPixel(319, 479, 0x07E0);
  gfx->fillRect(10, 20, 4, 3, 0x001F);
  delay(30);
  Serial.println("MM drawn");
  gfx->invertDisplay(true);
  delay(30);
  MM_DONE();
}
void loop() {}
