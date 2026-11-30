// model-matrix: relay module driven with digitalWrite (active high) on G0.
#include "mm_pins.h"
void setup() {
  MM_BEGIN();
  pinMode(MM_G0, OUTPUT);
  digitalWrite(MM_G0, LOW);
  for (int i = 0; i < 2; i++) { digitalWrite(MM_G0, HIGH); delay(300); digitalWrite(MM_G0, LOW); delay(200); }
  Serial.println("MM switched");
  MM_DONE();
}
void loop() {}
