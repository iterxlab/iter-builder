// model-matrix: Adafruit SHT4x Library 1.0.5 — examples/SHT4test core calls (serial, precision, getEvent).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_SHT4x.h>
Adafruit_SHT4x sht4;
bool sample(const char *tag) {
  sensors_event_t humidity, temp;
  if (!sht4.getEvent(&humidity, &temp)) return false;
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(temp.temperature, 4); Serial.print(' '); Serial.println(humidity.relative_humidity, 4);
  return true;
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!sht4.begin()) { MM_FAIL("begin"); return; }
  Serial.print("MM serial "); Serial.println(sht4.readSerial(), HEX);
  sht4.setPrecision(SHT4X_HIGH_PRECISION);
  sht4.setHeater(SHT4X_NO_HEATER);
  if (!sample("first")) { MM_FAIL("read"); return; }
  delay(150);  // the runner changes the scene when it sees "MM first"
  sht4.setPrecision(SHT4X_MED_PRECISION);
  if (!sample("second")) { MM_FAIL("read"); return; }
  MM_DONE();
}
void loop() {}
