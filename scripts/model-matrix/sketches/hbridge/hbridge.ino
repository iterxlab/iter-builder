// model-matrix: TB6612FNG channel A with core GPIO + analogWrite (SparkFun hookup-guide style).
#include "mm_pins.h"
void setup() {
  MM_BEGIN();
  pinMode(MM_G0, OUTPUT); pinMode(MM_G1, OUTPUT); pinMode(MM_G2, OUTPUT); pinMode(MM_G3, OUTPUT);
  digitalWrite(MM_G2, HIGH);                       // STBY high: driver enabled
  digitalWrite(MM_G0, HIGH); digitalWrite(MM_G1, LOW); analogWrite(MM_G3, 128);
  delay(300);
  Serial.println("MM forward");
  digitalWrite(MM_G0, LOW); digitalWrite(MM_G1, HIGH);
  delay(300);
  Serial.println("MM reversed");
  MM_DONE();
}
void loop() {}
