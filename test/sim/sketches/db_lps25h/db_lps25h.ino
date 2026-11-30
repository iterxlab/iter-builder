// Adafruit LPS2X 2.0.6 (Adafruit_LPS25) against the lps25h descriptor device (scripts/descriptor-pipeline step 3):
// begin_I2C() at 0x5D (WHO_AM_I, SWRESET, PD, 25 Hz) succeeds and at 0x5C fails; getEvent() pressure (hPa) and temperature
// after the first 40 ms sample, then again after "ready1".
#include <Wire.h>
#include <Adafruit_LPS2X.h>

Adafruit_LPS25 lps;
Adafruit_LPS25 absent;

void show(const char *tag) {
  sensors_event_t p, t;
  lps.getEvent(&p, &t);
  Serial.print(tag); Serial.print(' '); Serial.print(p.pressure, 5); Serial.print(' '); Serial.println(t.temperature, 5);
}

void setup() {
  Serial.begin(115200);
  bool ok = lps.begin_I2C(0x5D);
  bool bad = absent.begin_I2C(0x5C);
  Serial.print("begin "); Serial.print(ok); Serial.print(' '); Serial.println(bad);
  delay(100);
  show("v1");
  Serial.println("ready1");
  delay(100);
  show("v2");
  Serial.println("DP done");
}

void loop() {}
