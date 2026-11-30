// model-matrix: SparkFun ADXL345 1.0.0 over hardware SPI - examples/SparkFun_ADXL345_Example core calls
// (powerOn, setSpiBit(0) for 4-wire, setRangeSetting, setFullResBit, setRate, readAccel).
#include "mm_pins.h"
#include <SPI.h>
#include <SparkFun_ADXL345.h>
ADXL345 adxl = ADXL345(MM_CS);
void sample(const char *tag) {
  int x, y, z;
  adxl.readAccel(&x, &y, &z);  // read before printing: the runner changes the scene as soon as "MM first" appears
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(x); Serial.print(' '); Serial.print(y); Serial.print(' '); Serial.println(z);
}
void setup() {
  MM_BEGIN();
  adxl.powerOn();
  adxl.setSpiBit(0);
  adxl.setRangeSetting(16);
  adxl.setFullResBit(true);
  adxl.setRate(100);
  delay(30);
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  adxl.setRate(50);
  MM_DONE();
}
void loop() {}
