// model-matrix: Adafruit HTU21DF Library 1.1.2 — examples/HTU21DFtest core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_HTU21DF.h>
Adafruit_HTU21DF htu;
void sample(const char *tag) {
  float t = htu.readTemperature();
  float h = htu.readHumidity();
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(t, 4); Serial.print(' '); Serial.println(h, 4);
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!htu.begin()) { MM_FAIL("begin"); return; }
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  MM_DONE();
}
void loop() {}
