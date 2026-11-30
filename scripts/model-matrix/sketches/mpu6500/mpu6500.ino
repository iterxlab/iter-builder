// model-matrix: MPU9250_WE 1.2.17 — examples/MPU6500_all_data / MPU9250_acceleration_data core calls (accelerometer, gyro, temperature).
#include "mm_pins.h"
#include <Wire.h>
#include <MPU6500_WE.h>
MPU6500_WE imu(0x68);
void sample(const char *tag, bool all) {
  xyzFloat a = imu.getGValues();
  xyzFloat g = imu.getGyrValues();
  float temperature = imu.getTemperature();  // read everything before printing: the runner changes the scene as soon as "MM first" appears
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(a.x, 5); Serial.print(' '); Serial.print(a.y, 5); Serial.print(' '); Serial.print(a.z, 5);
  if (all) { Serial.print(' '); Serial.print(g.x, 4); Serial.print(' '); Serial.print(temperature, 3); }
  Serial.println();
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!imu.init()) { MM_FAIL("init"); return; }
  imu.setAccRange(MPU9250_ACC_RANGE_2G);
  imu.setGyrRange(MPU9250_GYRO_RANGE_250);
  delay(30);
  sample("first", true);
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second", true);
  imu.setAccRange(MPU9250_ACC_RANGE_4G);
  delay(30);
  sample("third", false);
  MM_DONE();
}
void loop() {}
