// model-matrix: TM1637 1.2.0 (avishorp TM1637Display) — examples/TM1637Test core calls. CLK=G0, DIO=G1.
#include "mm_pins.h"
#include <TM1637Display.h>
TM1637Display display(MM_G0, MM_G1);
void setup() {
  MM_BEGIN();
  display.setBrightness(5, true);
  display.showNumberDec(1234);
  Serial.println("MM first");
  delay(50);
  display.showNumberDecEx(56, 0b01000000, true);
  delay(50);
  MM_DONE();
}
void loop() {}
