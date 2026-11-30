// model-matrix: Adafruit NeoPixel 1.15.5 — examples/simple core calls: begin, setPixelColor, show.
#include "mm_pins.h"
#include <Adafruit_NeoPixel.h>
Adafruit_NeoPixel strip(8, MM_G0, NEO_GRB + NEO_KHZ800);
void setup() {
  MM_BEGIN();
  strip.begin();
  strip.clear();
  strip.setPixelColor(0, strip.Color(255, 0, 0));
  strip.setPixelColor(1, strip.Color(0, 255, 0));
  strip.setPixelColor(7, strip.Color(0, 0, 255));
  strip.show();
  delay(50);
  Serial.println("MM shown 1");
  strip.setPixelColor(2, strip.Color(10, 20, 30));
  strip.show();
  delay(50);
  Serial.println("MM shown 2");
  MM_DONE();
}
void loop() {}
