// model-matrix: OneButton 2.6.2 — examples/SimpleOneButton + attachLongPressStart (active low, internal pull-up on G0).
#include "mm_pins.h"
#include <OneButton.h>
OneButton btn(MM_G0, true, true);
int clicks = 0, longs = 0;
void waitFor(int *counter, int target, unsigned long ms) {
  unsigned long t = millis();
  while (*counter < target && millis() - t < ms) { btn.tick(); delay(2); }
  t = millis();
  while (millis() - t < 100) { btn.tick(); delay(2); }
}
void report(const char *tag) { Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(clicks); Serial.print(' '); Serial.println(longs); }
void setup() {
  MM_BEGIN();
  btn.attachClick([]() { clicks++; });
  btn.attachLongPressStart([]() { longs++; });
  btn.setPressMs(800);
  for (int i = 0; i < 20; i++) { btn.tick(); delay(5); }
  Serial.println("MM ready");
  waitFor(&clicks, 1, 2500);
  report("first");
  waitFor(&longs, 1, 3000);
  unsigned long t = millis();
  while (millis() - t < 800) { btn.tick(); delay(2); }  // let the long press end
  report("second");
  MM_DONE();
}
void loop() {}
