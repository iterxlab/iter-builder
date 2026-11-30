// model-matrix: Arduino core Blink + Fade (digitalWrite / analogWrite) on PWM0.
#include "mm_pins.h"
void setup() {
  MM_BEGIN();
  pinMode(MM_PWM0, OUTPUT);
  for (int i = 0; i < 3; i++) { digitalWrite(MM_PWM0, HIGH); delay(200); digitalWrite(MM_PWM0, LOW); delay(100); }
  Serial.println("MM blinked");
  analogWrite(MM_PWM0, 64);
  delay(100);  // keep the PWM phase short: the interval table keeps the latest 256 intervals (HOST_CONTRACT 6.2)
  MM_DONE();
}
void loop() {}
