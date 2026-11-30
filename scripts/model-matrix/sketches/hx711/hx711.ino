// model-matrix: bogde HX711 Arduino Library 0.7.5 — examples/HX711_basic_example + set_gain (DOUT G1, SCK G0).
#include "mm_pins.h"
#include <HX711.h>
HX711 scale;
void setup() {
  MM_BEGIN();
  scale.begin(MM_G1, MM_G0);
  if (!scale.wait_ready_timeout(2000)) { MM_FAIL("not ready"); return; }
  long v1 = scale.read();
  Serial.print("MM first "); Serial.println(v1);  // read before printing: the runner reacts to the tag
  delay(300);
  scale.read();
  long v2 = scale.read();
  Serial.print("MM second "); Serial.println(v2);
  scale.set_gain(64);
  scale.read();
  long v3 = scale.read();
  Serial.print("MM third "); Serial.println(v3);
  MM_DONE();
}
void loop() {}
