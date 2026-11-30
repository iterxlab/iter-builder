// model-matrix: PJRC Encoder 1.4.4 — examples/Basic (A on G0, B on G1).
#include "mm_pins.h"
#include <Encoder.h>
Encoder knob(MM_G0, MM_G1);
void setup() {
  MM_BEGIN();
  knob.write(0);
  Serial.println("MM ready");
  delay(300);
  long v1 = knob.read();
  Serial.print("MM first "); Serial.println(v1);
  delay(300);
  long v2 = knob.read();
  Serial.print("MM second "); Serial.println(v2);
  MM_DONE();
}
void loop() {}
