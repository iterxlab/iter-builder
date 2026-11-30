// model-matrix: Adafruit SGP30 Sensor 2.0.3 — examples/sgp30test core calls (begin, setHumidity, IAQmeasure, IAQmeasureRaw).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_SGP30.h>
Adafruit_SGP30 sgp;
bool sample(const char *tag) {
  if (!sgp.IAQmeasure() || !sgp.IAQmeasureRaw()) return false;
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(sgp.eCO2); Serial.print(' '); Serial.print(sgp.TVOC); Serial.print(' ');
  Serial.print(sgp.rawH2); Serial.print(' '); Serial.println(sgp.rawEthanol);
  return true;
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!sgp.begin()) { MM_FAIL("begin"); return; }
  Serial.print("MM serial "); Serial.print(sgp.serialnumber[0], HEX); Serial.print(' ');
  Serial.print(sgp.serialnumber[1], HEX); Serial.print(' '); Serial.println(sgp.serialnumber[2], HEX);
  if (!sgp.setHumidity(8200)) { MM_FAIL("setHumidity"); return; }  // 8.2 g/m3 absolute humidity
  // Datasheet: IAQ algorithm returns fixed 400 ppm / 0 ppb during the first 15 s after iaq_init; sample at 1 Hz like the example.
  for (int n = 0; n < 16; n++) {
    delay(1000);
    if (!sgp.IAQmeasure()) { MM_FAIL("periodic"); return; }
  }
  if (!sample("first")) { MM_FAIL("first"); return; }
  delay(1000);  // the runner changes the scene when it sees "MM first"
  if (!sample("second")) { MM_FAIL("second"); return; }
  MM_DONE();
}
void loop() {}
