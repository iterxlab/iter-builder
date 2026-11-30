// model-matrix: Adafruit AHTX0 2.0.6 — examples/adafruit_aht_test core calls (begin, getEvent).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_AHTX0.h>
Adafruit_AHTX0 aht;
bool sample(const char *tag) {
  sensors_event_t humidity, temp;
  if (!aht.getEvent(&humidity, &temp)) return false;
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(temp.temperature, 4); Serial.print(' '); Serial.println(humidity.relative_humidity, 4);
  return true;
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!aht.begin()) { MM_FAIL("begin"); return; }
  if (!sample("first")) { MM_FAIL("read"); return; }
  delay(150);  // the runner changes the scene when it sees "MM first"
  if (!sample("second")) { MM_FAIL("read"); return; }
  MM_DONE();
}
void loop() {}
