// model-matrix: IRremote 4.7.1 — examples/SimpleReceiver core calls (receiver OUT on G0).
#include "mm_pins.h"
#include <IRremote.hpp>
bool sample(const char *tag) {
  unsigned long start = millis();
  while (millis() - start < 2000) {
    if (IrReceiver.decode()) {
      const IRData d = IrReceiver.decodedIRData;
      IrReceiver.resume();
      // a real next press comes after the remote has been idle; within NEC_MAXIMUM_REPEAT_DISTANCE IRremote reports NEC2 / repeat
      delay(NEC_MAXIMUM_REPEAT_DISTANCE / 1000 + 1);
      Serial.print("MM "); Serial.print(tag); Serial.print(' ');
      Serial.print(getProtocolString(d.protocol)); Serial.print(' ');
      Serial.print(d.address); Serial.print(' '); Serial.print(d.command); Serial.print(' ');
      Serial.println((d.flags & IRDATA_FLAGS_IS_REPEAT) ? 1 : 0);
      return true;
    }
  }
  MM_FAIL("no frame");
  return false;
}
void setup() {
  MM_BEGIN();
  IrReceiver.begin(MM_G0, DISABLE_LED_FEEDBACK);
  delay(NEC_MAXIMUM_REPEAT_DISTANCE / 1000 + 1);  // a first press comes after the remote has been idle
  Serial.println("MM ready");
  if (!sample("first")) return;
  if (!sample("second")) return;
  MM_DONE();
}
void loop() {}
