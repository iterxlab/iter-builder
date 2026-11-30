// model-matrix: Adafruit SHT31 Library 2.2.2 — examples/SHT31test core calls (readBoth, heater).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_SHT31.h>
Adafruit_SHT31 sht31;
bool sample(const char *tag) {
  float t, h;
  if (!sht31.readBoth(&t, &h)) return false;
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(t, 4); Serial.print(' '); Serial.println(h, 4);
  return true;
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!sht31.begin(0x44)) { MM_FAIL("begin"); return; }
  if (!sample("first")) { MM_FAIL("read"); return; }
  delay(150);  // the runner changes the scene when it sees "MM first"
  if (!sample("second")) { MM_FAIL("read"); return; }
  sht31.heater(true);
  Serial.print("MM heater "); Serial.println(sht31.isHeaterEnabled() ? 1 : 0);
  MM_DONE();
}
void loop() {}
