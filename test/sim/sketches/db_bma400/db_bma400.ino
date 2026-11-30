// SparkFun BMA400 1.0.0 (Bosch BMA400 SensorAPI) against the bma400 descriptor device (scripts/descriptor-pipeline step 3):
// beginI2C() soft-resets (0xB6), checks CHIPID 0x90 and selects normal mode at 0x14; a second instance at 0x15 fails;
// reads x/y/z in g at the reset range (+-4 g), then at +-2 g. "ready<N>" lets the host change the acceleration.
#include <Wire.h>
#include "SparkFun_BMA400_Arduino_Library.h"

BMA400 accel;
BMA400 absent;

void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) {
  accel.getSensorData();
  Serial.print(tag); Serial.print(' '); Serial.print(accel.data.accelX, 5); Serial.print(' ');
  Serial.print(accel.data.accelY, 5); Serial.print(' '); Serial.println(accel.data.accelZ, 5);
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  Serial.print("begin "); Serial.print(accel.beginI2C(0x14) == BMA400_OK); Serial.print(' '); Serial.println(absent.beginI2C(0x15) == BMA400_OK);
  delay(20);
  show("m1");
  ready(1);
  accel.setRange(BMA400_RANGE_2G);
  delay(20);
  show("m2");
  Serial.println("DP done");
}
void loop() {}
