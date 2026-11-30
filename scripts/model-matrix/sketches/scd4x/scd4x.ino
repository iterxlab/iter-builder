// model-matrix: Sensirion I2C SCD4x 1.1.0 — examples/exampleUsage core calls (stop, set offset/altitude, periodic, read).
#include "mm_pins.h"
#include <Wire.h>
#include <SensirionI2cScd4x.h>
SensirionI2cScd4x sensor;
bool sample(const char *tag) {
  bool ready = false;
  unsigned long start = millis();
  do {
    delay(100);
    if (sensor.getDataReadyStatus(ready) != 0) return false;
  } while (!ready && millis() - start < 7000);
  if (!ready) return false;
  uint16_t co2; float t, h;
  int16_t err = sensor.readMeasurement(co2, t, h);
  if (err) { Serial.print("MM readerr "); Serial.println(err); return false; }
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(co2); Serial.print(' '); Serial.print(t, 3); Serial.print(' '); Serial.println(h, 3);
  return true;
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  sensor.begin(Wire, SCD41_I2C_ADDR_62);
  delay(30);
  sensor.wakeUp();  // as in the library example; wake_up is not acknowledged by the sensor
  if (sensor.stopPeriodicMeasurement() != 0) { MM_FAIL("stop"); return; }
  if (sensor.setTemperatureOffset(0) != 0) { MM_FAIL("setTemperatureOffset"); return; }
  if (sensor.setSensorAltitude(120) != 0) { MM_FAIL("setSensorAltitude"); return; }
  if (sensor.startPeriodicMeasurement() != 0) { MM_FAIL("start"); return; }
  if (!sample("first")) { MM_FAIL("first"); return; }
  delay(100);  // the runner changes the scene when it sees "MM first"
  if (!sample("second")) { MM_FAIL("second"); return; }
  sensor.stopPeriodicMeasurement();
  MM_DONE();
}
void loop() {}
