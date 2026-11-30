// model-matrix: SparkFun VL53L1X 1.2.12 - examples/Example1_ReadDistance core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <SparkFun_VL53L1X.h>
SFEVL53L1X sensor;
bool sample(const char *tag) {
  sensor.startRanging();
  unsigned long t = millis();
  while (!sensor.checkForDataReady()) { if (millis() - t > 500) { MM_FAIL("data ready timeout"); return false; } delay(1); }
  int mm = sensor.getDistance();
  int status = sensor.getRangeStatus();
  sensor.clearInterrupt();
  sensor.stopRanging();
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(mm); Serial.print(' '); Serial.println(status);
  return true;
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (sensor.begin() != 0) { MM_FAIL("begin"); return; }  // the library returns 0 on success
  if (!sample("first")) return;
  delay(150);  // the runner changes the scene when it sees "MM first"
  if (!sample("second")) return;
  sensor.setI2CAddress(0x2A << 1);  // the ULD takes an 8-bit address byte
  if (!sample("third")) return;
  MM_DONE();
}
void loop() {}
