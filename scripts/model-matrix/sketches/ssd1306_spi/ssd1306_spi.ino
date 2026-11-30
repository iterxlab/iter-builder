// model-matrix: Adafruit SSD1306 2.5.17 hardware SPI — examples/ssd1306_128x64_spi core calls.
#include "mm_pins.h"
#include <SPI.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
Adafruit_SSD1306 display(128, 64, &SPI, MM_DC, MM_RST, MM_CS);
void setup() {
  MM_BEGIN();
  if (!display.begin(SSD1306_SWITCHCAPVCC)) { MM_FAIL("begin"); return; }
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
