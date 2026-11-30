// model-matrix: Adafruit SGP40 Sensor 1.1.4 — examples/sgp40_test core calls (begin, measureRaw with T/RH compensation).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_SGP40.h>
Adafruit_SGP40 sgp;
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!sgp.begin()) { MM_FAIL("begin"); return; }
  Serial.print("MM serial "); Serial.print(sgp.serialnumber[0], HEX); Serial.print(' ');
  Serial.print(sgp.serialnumber[1], HEX); Serial.print(' '); Serial.println(sgp.serialnumber[2], HEX);
  Serial.print("MM first "); Serial.println(sgp.measureRaw(23.5, 41.3));
  delay(150);  // the runner changes the scene when it sees "MM first"
  Serial.print("MM second "); Serial.println(sgp.measureRaw(23.5, 41.3));
  MM_DONE();
}
void loop() {}
