// model-matrix: Adafruit_VL6180X 1.4.4 - examples/vl6180x core calls (readRange, readRangeStatus, readLux, setAddress).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_VL6180X.h>
Adafruit_VL6180X vl;
void sample(const char *tag, bool light) {
  uint8_t range = vl.readRange();
  uint8_t status = vl.readRangeStatus();
  float lux = light ? vl.readLux(VL6180X_ALS_GAIN_1) : 0;  // read everything before printing: the runner changes the scene as soon as "MM first" appears
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(range); Serial.print(' '); Serial.print(status);
  if (light) { Serial.print(' '); Serial.print(lux, 3); }
  Serial.println();
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!vl.begin()) { MM_FAIL("begin"); return; }
  sample("first", true);
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second", true);
  if (!vl.setAddress(0x2A)) { MM_FAIL("setAddress"); return; }
  sample("third", false);
  MM_DONE();
}
void loop() {}
