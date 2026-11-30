// model-matrix: Arduino core tone() (toneMelody example) on G0.
#include "mm_pins.h"
void setup() {
  MM_BEGIN();
  tone(MM_G0, 1000, 300);
  delay(400);
  tone(MM_G0, 2000);
  delay(200);
  Serial.println("MM toned");
  MM_DONE();
}
void loop() {}
