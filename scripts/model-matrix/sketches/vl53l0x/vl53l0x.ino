// model-matrix: Pololu VL53L0X 1.3.1 - examples/Single core calls (init, setTimeout, readRangeSingleMillimeters, setAddress).
#include "mm_pins.h"
#include <Wire.h>
#include <VL53L0X.h>
VL53L0X sensor;
void sample(const char *tag) {
  uint16_t mm = sensor.readRangeSingleMillimeters();
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(mm); Serial.print(' '); Serial.println(sensor.timeoutOccurred() ? 1 : 0);
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  sensor.setTimeout(500);
  if (!sensor.init()) { MM_FAIL("init"); return; }
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  sensor.setAddress(0x2A);
  sample("third");
  MM_DONE();
}
void loop() {}
