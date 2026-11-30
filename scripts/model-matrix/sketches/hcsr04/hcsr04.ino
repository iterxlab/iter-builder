// model-matrix: NewPing 1.9.7 — examples/NewPingExample (TRIG G0, ECHO G1, max 400 cm).
#include "mm_pins.h"
#include <NewPing.h>
NewPing sonar(MM_G0, MM_G1, 400);
void sample(const char *tag) {
  unsigned long us = sonar.ping();
  delay(60);
  unsigned long cm = sonar.ping_cm();
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(us); Serial.print(' '); Serial.println(cm);
}
void setup() {
  MM_BEGIN();
  delay(50);
  sample("first");
  delay(200);
  sample("second");
  MM_DONE();
}
void loop() {}
