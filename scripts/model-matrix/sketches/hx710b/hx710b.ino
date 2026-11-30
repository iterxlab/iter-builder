// model-matrix: Rob Tillaart HX710AB 0.3.1 — examples/HX710B_demo core calls (DOUT G1, SCK G0).
// read(true) reads the differential input; read(false) selects the 26th-pulse input for the next conversion.
#include "mm_pins.h"
#include <HX710AB.h>
HX710B hx(MM_G1, MM_G0);
void setup() {
  MM_BEGIN();
  hx.begin();
  hx.set_timeout(2000);
  long v1 = hx.read(true);
  Serial.print("MM first "); Serial.println(v1);  // read before printing: the runner reacts to the tag
  delay(300);
  hx.read(true);
  long v2 = hx.read(true);
  Serial.print("MM second "); Serial.println(v2);
  hx.read(false);
  long v3 = hx.read(false);
  Serial.print("MM third "); Serial.println(v3);
  MM_DONE();
}
void loop() {}
