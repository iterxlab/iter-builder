// model-matrix: SHT2x 0.5.6 (Rob Tillaart) — examples/SHT2x_demo + SHT2x_resolution core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <SHT2x.h>
SHT2x sht;
bool sample(const char *tag) {
  if (!sht.read()) return false;
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(sht.getTemperature(), 4); Serial.print(' '); Serial.println(sht.getHumidity(), 4);
  return true;
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!sht.begin()) { MM_FAIL("begin"); return; }
  if (!sample("first")) { MM_FAIL("read"); return; }
  delay(150);  // the runner changes the scene when it sees "MM first"
  if (!sample("second")) { MM_FAIL("read"); return; }
  if (!sht.setResolution(3)) { MM_FAIL("setResolution"); return; }  // RH 11 bit / T 11 bit
  if (!sample("third")) { MM_FAIL("read"); return; }
  MM_DONE();
}
void loop() {}
