// model-matrix: TCS3200 with the Arduino core (the usual tutorial code): S0..S3 on G0..G3, OUT on G4, 20 % scaling.
#include "mm_pins.h"
unsigned long lowUs(uint8_t s2, uint8_t s3) {
  digitalWrite(MM_G2, s2); digitalWrite(MM_G3, s3);
  delay(20);
  return pulseIn(MM_G4, LOW, 100000UL);
}
void sample(const char *tag) {
  unsigned long r = lowUs(LOW, LOW);    // red photodiodes
  unsigned long g = lowUs(HIGH, HIGH);  // green photodiodes
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(r); Serial.print(' '); Serial.println(g);
}
void setup() {
  MM_BEGIN();
  pinMode(MM_G0, OUTPUT); pinMode(MM_G1, OUTPUT); pinMode(MM_G2, OUTPUT); pinMode(MM_G3, OUTPUT);
  pinMode(MM_G4, INPUT);
  digitalWrite(MM_G0, HIGH); digitalWrite(MM_G1, LOW);  // 20 % output frequency scaling
  sample("first");
  delay(200);
  sample("second");
  MM_DONE();
}
void loop() {}
