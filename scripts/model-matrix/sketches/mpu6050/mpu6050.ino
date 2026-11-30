// model-matrix: Adafruit MPU6050 2.2.9 — examples/basic_readings core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>
Adafruit_MPU6050 mpu;
void sample(const char *tag, bool all) {
  sensors_event_t a, g, t;
  mpu.getEvent(&a, &g, &t);  // read everything before printing: the runner changes the scene as soon as "MM first" appears
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(a.acceleration.x, 5); Serial.print(' ');
  Serial.print(a.acceleration.y, 5); Serial.print(' ');
  Serial.print(a.acceleration.z, 5);
  if (all) { Serial.print(' '); Serial.print(g.gyro.x, 5); Serial.print(' '); Serial.print(t.temperature, 4); }
  Serial.println();
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!mpu.begin()) { MM_FAIL("begin"); return; }
  mpu.setAccelerometerRange(MPU6050_RANGE_2_G);
  mpu.setGyroRange(MPU6050_RANGE_250_DEG);
  mpu.setFilterBandwidth(MPU6050_BAND_21_HZ);
  delay(50);
  sample("first", true);
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second", true);
  mpu.setAccelerometerRange(MPU6050_RANGE_8_G);
  mpu.setGyroRange(MPU6050_RANGE_500_DEG);
  delay(50);
  sample("third", false);
  MM_DONE();
}
void loop() {}
