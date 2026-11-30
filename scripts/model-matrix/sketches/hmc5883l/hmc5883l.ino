// model-matrix: Adafruit HMC5883 Unified 1.2.4 - examples/magsensor core calls (getEvent, setMagGain).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_HMC5883_U.h>
Adafruit_HMC5883_Unified mag(12345);
// Wait for a fresh measurement (status register 0x09 RDY) so each line reads a conversion made after the scene change.
bool ready() {
  for (int n = 0; n < 100; n++) {
    Wire.beginTransmission(0x1e); Wire.write(0x09);
    if (Wire.endTransmission() != 0) return false;
    if (Wire.requestFrom(0x1e, 1) == 1 && (Wire.read() & 1)) return true;
    delay(5);
  }
  return false;
}
void sample(const char *tag) {
  ready();
  sensors_event_t e;
  mag.getEvent(&e);
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(e.magnetic.x, 3); Serial.print(' '); Serial.print(e.magnetic.y, 3); Serial.print(' '); Serial.println(e.magnetic.z, 3);
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!mag.begin()) { MM_FAIL("begin"); return; }
  delay(100);
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  mag.setMagGain(HMC5883_MAGGAIN_4_0);
  delay(200);  // the datasheet applies a new gain from the next measurement on
  sample("drop");
  sample("third");
  MM_DONE();
}
void loop() {}
