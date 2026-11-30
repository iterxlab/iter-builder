// model-matrix: Adafruit INA219 1.2.3 - examples/getcurrent core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_INA219.h>
Adafruit_INA219 ina;
void sample(const char *tag, bool power) {
  // read everything before printing: the runner changes the scene as soon as "MM first" appears
  float bus = ina.getBusVoltage_V(), shunt = ina.getShuntVoltage_mV(), current = ina.getCurrent_mA(), mw = power ? ina.getPower_mW() : 0;
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(bus, 3); Serial.print(' ');
  Serial.print(shunt, 3); Serial.print(' ');
  Serial.print(current, 3);
  if (power) { Serial.print(' '); Serial.print(mw, 3); }
  Serial.println();
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!ina.begin()) { MM_FAIL("begin"); return; }
  delay(50);
  sample("first", true);
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second", true);
  ina.setCalibration_32V_1A();
  delay(50);
  sample("third", false);
  MM_DONE();
}
void loop() {}
