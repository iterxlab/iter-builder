// model-matrix: Adafruit SH110X 2.1.15 SH1106G (spi) — SPI constructor core calls.
#include "mm_pins.h"
#include <SPI.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SH110X.h>
Adafruit_SH1106G display(128, 64, &SPI, MM_DC, MM_RST, MM_CS);
void setup() {
  MM_BEGIN();
  if (!display.begin(0, true)) { MM_FAIL("begin"); return; }
  display.clearDisplay();
  display.drawPixel(0, 0, SH110X_WHITE);
  display.drawPixel(127, 0, SH110X_WHITE);
  display.drawPixel(0, 63, SH110X_WHITE);
  display.drawPixel(127, 63, SH110X_WHITE);
  display.fillRect(10, 10, 8, 4, SH110X_WHITE);
  display.display();
  Serial.println("MM drawn");
  display.invertDisplay(true);
  delay(50);
  MM_DONE();
}
void loop() {}
