// model-matrix: MD_MAX72XX 3.5.1 (FC16_HW, hardware SPI, 1 module) — examples/MD_MAX72xx_Test core calls.
#include "mm_pins.h"
#include <SPI.h>
#include <MD_MAX72xx.h>
MD_MAX72XX mx(MD_MAX72XX::FC16_HW, MM_CS, 1);
void setup() {
  MM_BEGIN();
  if (!mx.begin()) { MM_FAIL("begin"); return; }
  mx.control(MD_MAX72XX::INTENSITY, 3);
  mx.setColumn(0, 0x81);
  mx.setPoint(3, 5, true);
  delay(30);
  Serial.println("MM drawn");
  MM_DONE();
}
void loop() {}
