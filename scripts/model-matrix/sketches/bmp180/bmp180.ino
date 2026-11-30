// model-matrix: Adafruit BMP085 Library 1.2.4 — examples/BMP085test core calls (ultra-high-resolution mode).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_BMP085.h>
Adafruit_BMP085 bmp;
void sample(const char *tag) {
  float t = bmp.readTemperature();
  int32_t p = bmp.readPressure();
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(t, 2); Serial.print(' '); Serial.println(p);
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!bmp.begin(BMP085_ULTRAHIGHRES)) { MM_FAIL("begin"); return; }
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  MM_DONE();
}
void loop() {}
