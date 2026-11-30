// Adafruit LSM6DS 4.7.4 (Adafruit_LSM6DSOX class, WHO_AM_I 6Ch) against the lsm6dso descriptor device (scripts/descriptor-pipeline step 3):
// begin_I2C() at 0x6A (WHO_AM_I, SW_RESET poll, BDU, I3C_disable, 104 Hz / ±4 g / 2000 dps) succeeds and at 0x6B fails; getEvent() reads the 14-byte block;
// after "ready1" the host sets new values and the sketch switches to ±16 g and 125 dps.
#include <Wire.h>
#include <Adafruit_LSM6DSOX.h>

Adafruit_LSM6DSOX imu;
Adafruit_LSM6DSOX absent;

void dump(const char *tag) {
  sensors_event_t a, g, t;
  imu.getEvent(&a, &g, &t);
  Serial.print(tag); Serial.print(' ');
  Serial.print(imu.rawAccX); Serial.print(' '); Serial.print(imu.rawAccY); Serial.print(' '); Serial.print(imu.rawAccZ); Serial.print(' ');
  Serial.print(imu.rawGyroX); Serial.print(' '); Serial.print(imu.rawGyroY); Serial.print(' '); Serial.print(imu.rawGyroZ); Serial.print(' ');
  Serial.print(imu.rawTemp); Serial.print(' ');
  Serial.print(a.acceleration.x, 4); Serial.print(' '); Serial.print(g.gyro.z, 5); Serial.print(' '); Serial.println(t.temperature, 4);
}

void setup() {
  Serial.begin(115200);
  bool ok = imu.begin_I2C(0x6A);
  bool bad = absent.begin_I2C(0x6B);
  Serial.print("begin "); Serial.print(ok); Serial.print(' '); Serial.println(bad);
  delay(50);
  dump("v1");
  imu.setAccelRange(LSM6DS_ACCEL_RANGE_16_G);
  imu.setGyroRange(LSM6DS_GYRO_RANGE_125_DPS);
  Serial.println("ready1");
  delay(50);
  dump("v2");
  Serial.println("DP done");
}

void loop() {}
