// Adafruit LPS35HW 1.0.6 against the lps35hw descriptor device (scripts/descriptor-pipeline step 3):
// begin_I2C() at 0x5D (WHO_AM_I 0xB1, SWRESET, 10 Hz, BDU) succeeds and at 0x5C fails; readTemperature() then readPressure()
// (BDU holds the pair until PRESS_OUT_H is read), before and after "ready1".
#include <Wire.h>
#include <Adafruit_LPS35HW.h>

Adafruit_LPS35HW lps;
Adafruit_LPS35HW absent;

void show(const char *tag) {
  float t = lps.readTemperature();
  float p = lps.readPressure();
  Serial.print(tag); Serial.print(' '); Serial.print(p, 5); Serial.print(' '); Serial.println(t, 3);
}

void setup() {
  Serial.begin(115200);
  bool ok = lps.begin_I2C(0x5D);
  bool bad = absent.begin_I2C(0x5C);
  Serial.print("begin "); Serial.print(ok); Serial.print(' '); Serial.println(bad);
  delay(200);
  show("v1");
  Serial.println("ready1");
  delay(300);
  show("v2");
  Serial.println("DP done");
}

void loop() {}
