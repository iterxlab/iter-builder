// model-matrix: INA226 0.6.6 (Rob Tillaart) - examples/INA226_demo core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <INA226.h>
INA226 ina(0x40);
void sample(const char *tag) {
  // read everything before printing: the runner changes the scene as soon as "MM first" appears
  float bus = ina.getBusVoltage(), shunt = ina.getShuntVoltage(), current = ina.getCurrent();
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(bus, 4); Serial.print(' ');
  Serial.print(shunt, 6); Serial.print(' ');
  Serial.println(current, 6);
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!ina.begin()) { MM_FAIL("begin"); return; }
  if (ina.setMaxCurrentShunt(0.8, 0.1) != 0) { MM_FAIL("setMaxCurrentShunt"); return; }
  delay(30);
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  if (!ina.setAverage(INA226_16_SAMPLES)) { MM_FAIL("setAverage"); return; }
  MM_DONE();
}
void loop() {}
