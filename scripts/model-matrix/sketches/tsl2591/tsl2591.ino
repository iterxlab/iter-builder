// model-matrix: Adafruit TSL2591 Library 1.4.5 — examples/tsl2591 core calls (setGain, setTiming, getFullLuminosity).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_TSL2591.h>
Adafruit_TSL2591 tsl(2591);
void sample(const char *tag) {
  uint32_t lum = tsl.getFullLuminosity();
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(lum & 0xFFFF); Serial.print(' '); Serial.println(lum >> 16);
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!tsl.begin()) { MM_FAIL("begin"); return; }
  tsl.setGain(TSL2591_GAIN_HIGH);
  tsl.setTiming(TSL2591_INTEGRATIONTIME_100MS);
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  tsl.setGain(TSL2591_GAIN_MED);
  tsl.setTiming(TSL2591_INTEGRATIONTIME_200MS);
  sample("third");
  MM_DONE();
}
void loop() {}
