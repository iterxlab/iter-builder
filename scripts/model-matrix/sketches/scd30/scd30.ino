// model-matrix: SparkFun SCD30 Arduino Library 1.0.20 — Example1_BasicReadings + Example2_SetOptions core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <SparkFun_SCD30_Arduino_Library.h>
SCD30 scd;
bool sample(const char *tag) {
  unsigned long start = millis();
  while (!scd.dataAvailable()) {
    if (millis() - start > 6000) return false;
    delay(50);
  }
  if (!scd.readMeasurement()) return false;
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(scd.getCO2()); Serial.print(' ');
  Serial.print(scd.getTemperature(), 3); Serial.print(' ');
  Serial.println(scd.getHumidity(), 3);
  return true;
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!scd.begin()) { MM_FAIL("begin"); return; }
  scd.setMeasurementInterval(2);
  scd.setAltitudeCompensation(120);
  if (!sample("first")) { MM_FAIL("first"); return; }
  delay(100);  // the runner changes the scene when it sees "MM first"
  if (!sample("second")) { MM_FAIL("second"); return; }
  MM_DONE();
}
void loop() {}
