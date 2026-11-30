// model-matrix: 74HC125 channel 1 through core GPIO: A1=G0 (out), /OE1=G2 (out), Y1=G1 (in, pull-up).
#include "mm_pins.h"
void setup() {
  MM_BEGIN();
  pinMode(MM_G0, OUTPUT); pinMode(MM_G2, OUTPUT); pinMode(MM_G1, INPUT_PULLUP);
  digitalWrite(MM_G2, LOW);
  digitalWrite(MM_G0, HIGH); delay(5); int a = digitalRead(MM_G1);
  digitalWrite(MM_G0, LOW);  delay(5); int b = digitalRead(MM_G1);
  digitalWrite(MM_G2, HIGH); delay(5); int c = digitalRead(MM_G1);   // high-Z: pull-up
  digitalWrite(MM_G2, LOW); digitalWrite(MM_G0, HIGH); delay(5); int d = digitalRead(MM_G1);
  Serial.print("MM first "); Serial.print(a); Serial.print(' '); Serial.print(b); Serial.print(' '); Serial.print(c); Serial.print(' '); Serial.println(d);
  MM_DONE();
}
void loop() {}
