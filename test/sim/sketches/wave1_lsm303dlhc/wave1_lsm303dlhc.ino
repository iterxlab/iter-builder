// Wave 1 Models-A E2E: Adafruit LSM303DLHC@1.0.4 against lsm303dlhc-accel (0x19) + lsm303dlhc-mag (0x1E) on UNO I2C.
// Verifies accel & mag begin(), 75 Hz mag rate, ±1.3 G then ±4.0 G gain switching, and calibrated accel + mag sim stimuli.
#include <Wire.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_LSM303_U.h>

Adafruit_LSM303_Accel_Unified accel(54321);
Adafruit_LSM303_Mag_Unified mag(12345);

static void dump(const char *tag) {
  sensors_event_t ae, me;
  bool aok = accel.getEvent(&ae);
  bool mok = mag.getEvent(&me);
  Serial.print(tag); Serial.print(' ');
  Serial.print(aok ? 1 : 0); Serial.print(' ');
  Serial.print(mok ? 1 : 0); Serial.print(' ');
  Serial.print(accel.raw.x); Serial.print(' '); Serial.print(accel.raw.y); Serial.print(' '); Serial.print(accel.raw.z); Serial.print(' ');
  Serial.print(ae.acceleration.x, 4); Serial.print(' ');
  Serial.print(mag.raw.x); Serial.print(' '); Serial.print(mag.raw.y); Serial.print(' '); Serial.print(mag.raw.z); Serial.print(' ');
  Serial.print(me.magnetic.x, 3); Serial.print(' '); Serial.println(me.magnetic.z, 3);
}

void setup() {
  Serial.begin(115200);
  bool aok = accel.begin();
  bool mok = mag.begin();
  Serial.print("begin "); Serial.print(aok ? 1 : 0); Serial.print(' '); Serial.println(mok ? 1 : 0);
  mag.setMagRate(LSM303_MAGRATE_75);
  delay(30);
  dump("v1");

  mag.setMagGain(LSM303_MAGGAIN_4_0);
  Serial.println("ready1");
  delay(30);
  dump("v2");
  Serial.println("WAVE1 done");
}

void loop() {}
