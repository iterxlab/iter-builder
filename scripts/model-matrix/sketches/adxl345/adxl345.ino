// model-matrix: Adafruit ADXL345 1.3.4 - examples/sensortest core calls (begin, setRange, setDataRate, getEvent).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_ADXL345_U.h>
Adafruit_ADXL345_Unified accel(12345);
void sample(const char *tag) {
  sensors_event_t e;
  accel.getEvent(&e);  // read before printing: the runner changes the scene as soon as "MM first" appears
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(e.acceleration.x, 5); Serial.print(' '); Serial.print(e.acceleration.y, 5); Serial.print(' '); Serial.println(e.acceleration.z, 5);
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!accel.begin(0x53)) { MM_FAIL("begin"); return; }
  accel.setRange(ADXL345_RANGE_16_G);
  delay(30);
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  accel.setDataRate(ADXL345_DATARATE_50_HZ);
  MM_DONE();
}
void loop() {}
