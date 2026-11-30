// model-matrix: Adafruit SSD1306 2.5.17 — examples/ssd1306_128x64_i2c core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
Adafruit_SSD1306 display(128, 64, &Wire, -1);
void setup() {
  MM_BEGIN();
  if (!display.begin(SSD1306_SWITCHCAPVCC, 0x3C)) { MM_FAIL("begin"); return; }
  display.clearDisplay();
  display.drawPixel(0, 0, SSD1306_WHITE);
  display.drawPixel(127, 0, SSD1306_WHITE);
  display.drawPixel(0, 63, SSD1306_WHITE);
  display.drawPixel(127, 63, SSD1306_WHITE);
  display.fillRect(10, 10, 8, 4, SSD1306_WHITE);
  display.display();
  Serial.println("MM drawn");
  display.invertDisplay(true);
  delay(50);
  MM_DONE();
}
void loop() {}
