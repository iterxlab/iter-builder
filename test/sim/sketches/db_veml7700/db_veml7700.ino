// Adafruit VEML7700 Library 2.1.6 against the veml7700 descriptor device (scripts/descriptor-pipeline step 3):
// begin() (gain 1/8, 100 ms, power on), readALS() and readLux() at the default settings; then gain x2 / 800 ms after the host sets a new illuminance.
// "a" lines: raw ALS counts, library lux (VEML_LUX_NORMAL), gain code, IT code.
#include <Wire.h>
#include "Adafruit_VEML7700.h"

Adafruit_VEML7700 veml;

void show(const char *tag) {
  uint16_t raw = veml.readALS(true);  // wait two integration times (readALS() alone does not wait)
  float lux = veml.readLux();
  Serial.print(tag); Serial.print(' '); Serial.print(raw); Serial.print(' '); Serial.print(lux, 4);
  Serial.print(' '); Serial.print(veml.getGain()); Serial.print(' '); Serial.println(veml.getIntegrationTime());
}

void setup() {
  Serial.begin(115200);
  Serial.print("begin "); Serial.println(veml.begin());
  show("a1");
  Serial.println("ready1");
  delay(20);
  veml.setGain(VEML7700_GAIN_2);
  veml.setIntegrationTime(VEML7700_IT_800MS);
  show("a2");
  Serial.println("DP done");
}

void loop() {}
