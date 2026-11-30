// model-matrix: DC motor terminals M1=G0, M2=G3 driven by core GPIO (forward 1 s, then reverse 1 s).
#include "mm_pins.h"
void setup() {
  MM_BEGIN();
  pinMode(MM_G0, OUTPUT); pinMode(MM_G3, OUTPUT);
  digitalWrite(MM_G0, HIGH); digitalWrite(MM_G3, LOW);
  delay(1000);
  Serial.println("MM forward");
  digitalWrite(MM_G0, LOW); digitalWrite(MM_G3, HIGH);
  delay(1000);
  Serial.println("MM reversed");
  MM_DONE();
}
void loop() {}
