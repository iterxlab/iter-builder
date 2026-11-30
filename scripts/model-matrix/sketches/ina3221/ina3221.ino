// model-matrix: Adafruit INA3221 1.0.3 - examples/simpletest core calls (begin, setShuntResistance, getBusVoltage, getCurrentAmps, setAveragingMode).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_INA3221.h>
Adafruit_INA3221 ina;
void sample(const char *tag) {
  float v[3], a[3];
  for (uint8_t ch = 0; ch < 3; ch++) { v[ch] = ina.getBusVoltage(ch); a[ch] = ina.getCurrentAmps(ch); }  // read before printing
  Serial.print("MM "); Serial.print(tag);
  for (uint8_t ch = 0; ch < 3; ch++) { Serial.print(' '); Serial.print(v[ch], 4); Serial.print(' '); Serial.print(a[ch], 4); }
  Serial.println();
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!ina.begin(0x40, &Wire)) { MM_FAIL("begin"); return; }
  for (uint8_t ch = 0; ch < 3; ch++) ina.setShuntResistance(ch, 0.1);
  delay(50);
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  if (!ina.setAveragingMode(INA3221_AVG_16_SAMPLES)) { MM_FAIL("setAveragingMode"); return; }
  MM_DONE();
}
void loop() {}
