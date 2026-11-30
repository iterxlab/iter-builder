// ICM20689 1.1.3 (Bolder Flight style driver) against the icm20689 device: begin() resets, checks WHO_AM_I 0x98 and verifies
// every configuration write by reading it back; ±2 g / ±250 dps; raw codes are printed so the test can check the datasheet scales.
// The library converts temperature with the MPU-6500 constants (333.87 LSB/C, 21 C), not ICM-20689's 326.8 / 25 C.
#include <Wire.h>
#include <ICM20689.h>
ICM20689 sensor(Wire, 0x68), absent(Wire, 0x69);
void sample(const char *tag) {
  sensor.readSensor();
  Serial.print(tag); Serial.print(' '); Serial.print(sensor.getAccelX_mss(), 5); Serial.print(' '); Serial.print(sensor.getAccelY_mss(), 5); Serial.print(' ');
  Serial.print(sensor.getAccelZ_mss(), 5); Serial.print(' '); Serial.print(sensor.getGyroX_rads(), 5); Serial.print(' '); Serial.println(sensor.getTemperature_C(), 3);
}
void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  if (absent.begin() >= 0 || sensor.begin() < 0) { Serial.println("init failed"); return; }
  sensor.setAccelRange(ICM20689::ACCEL_RANGE_2G); sensor.setGyroRange(ICM20689::GYRO_RANGE_250DPS);
  delay(30); sample("first"); delay(150); sample("second"); Serial.println("E3 done");
}
void loop() {}
