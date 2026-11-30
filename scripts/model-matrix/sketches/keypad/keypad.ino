// model-matrix: Keypad 3.1.1 — examples/HelloKeypad (4x3, rows G0..G3, cols G4..G6).
#include "mm_pins.h"
#include <Keypad.h>
char labels[4][3] = {{'1', '2', '3'}, {'4', '5', '6'}, {'7', '8', '9'}, {'*', '0', '#'}};
byte rows[4] = {MM_G0, MM_G1, MM_G2, MM_G3};
byte cols[3] = {MM_G4, MM_G5, MM_G6};
Keypad pad(makeKeymap(labels), rows, cols, 4, 3);
void sample(const char *tag) {
  unsigned long start = millis();
  char found = NO_KEY;
  while (millis() - start < 300) { char k = pad.getKey(); if (k != NO_KEY && found == NO_KEY) found = k; delay(1); }
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.println(found == NO_KEY ? '-' : found);
}
void setup() {
  MM_BEGIN();
  pad.setDebounceTime(5);
  Serial.println("MM ready");
  sample("first");
  sample("second");
  MM_DONE();
}
void loop() {}
