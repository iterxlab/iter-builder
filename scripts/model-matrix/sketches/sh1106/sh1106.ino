// model-matrix: Adafruit SH110X 2.1.15 SH1106G (i2c) — examples/SH1106_128x64_i2c_QTPY core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SH110X.h>
Adafruit_SH1106G display(128, 64, &Wire, -1);
void setup() {
  MM_BEGIN();
  if (!display.begin(0x3C, true)) { MM_FAIL("begin"); return; }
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
