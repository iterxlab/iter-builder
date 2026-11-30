// model-matrix: BH1750 1.3.0 (claws) — examples/BH1750test + BH1750advanced core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <BH1750.h>
BH1750 meter(0x23);
float waitRead() {
  unsigned long t = millis();
  while (!meter.measurementReady(true) && millis() - t < 1000) delay(5);
  return meter.readLightLevel();
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!meter.begin(BH1750::CONTINUOUS_HIGH_RES_MODE)) { MM_FAIL("begin"); return; }
  delay(200);
  Serial.print("MM first "); Serial.println(waitRead(), 2);
  delay(400);  // the runner changes the scene when it sees "MM first"
  waitRead();
  Serial.print("MM second "); Serial.println(waitRead(), 2);
  if (!meter.setMTreg(138)) { MM_FAIL("setMTreg"); return; }
  delay(300);
  waitRead();
  Serial.print("MM third "); Serial.println(waitRead(), 2);
  MM_DONE();
}
void loop() {}
