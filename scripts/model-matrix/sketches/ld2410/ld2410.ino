// model-matrix: ncmreynolds ld2410 0.2.2 — examples/basicSensor core calls (256000 on Serial1) + setMaxValues.
#include "mm_pins.h"
#include <ld2410.h>
MM_UART_DECLARE();
ld2410 radar;
bool sample(const char *tag) {
  unsigned long start = millis();
  unsigned long seen = 0;
  while (millis() - start < 1500) {
    if (radar.read()) seen++;
    if (seen > 3 && radar.presenceDetected()) {
      Serial.print("MM "); Serial.print(tag); Serial.print(' ');
      Serial.print(radar.presenceDetected()); Serial.print(' ');
      Serial.print(radar.movingTargetDistance()); Serial.print(' '); Serial.print(radar.movingTargetEnergy()); Serial.print(' ');
      Serial.print(radar.stationaryTargetDistance()); Serial.print(' '); Serial.println(radar.stationaryTargetEnergy());
      return true;
    }
    delay(1);
  }
  MM_FAIL("no report");
  return false;
}
void setup() {
  MM_BEGIN();
  MM_UART_BEGIN(256000);
  if (!radar.begin(mmPort)) { MM_FAIL("begin"); return; }
  if (!sample("first")) return;
  delay(400);
  if (!sample("second")) return;
  if (!radar.setMaxValues(6, 6, 5)) { MM_FAIL("setMaxValues"); return; }
  MM_DONE();
}
void loop() {}
