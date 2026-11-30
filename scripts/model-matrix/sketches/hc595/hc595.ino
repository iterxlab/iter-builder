// model-matrix: Arduino core shiftOut into two daisy-chained 74HC595 (DS=G0, SHCP=G1, STCP=G2, Q7S=G3).
#include "mm_pins.h"
void setup() {
  MM_BEGIN();
  pinMode(MM_G0, OUTPUT); pinMode(MM_G1, OUTPUT); pinMode(MM_G2, OUTPUT); pinMode(MM_G3, INPUT);
  digitalWrite(MM_G2, LOW);
  shiftOut(MM_G0, MM_G1, MSBFIRST, 0x3C);
  shiftOut(MM_G0, MM_G1, MSBFIRST, 0xA5);
  digitalWrite(MM_G2, HIGH); digitalWrite(MM_G2, LOW);
  delay(5);
  Serial.print("MM first "); Serial.println(digitalRead(MM_G3));
  MM_DONE();
}
void loop() {}
