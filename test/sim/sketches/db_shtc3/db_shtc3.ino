// Adafruit SHTC3 Library 1.0.2 against the shtc3 descriptor device (scripts/descriptor-pipeline step 3):
// begin() (wakeup, soft reset, ID check), a normal-mode read (no stretching, polls the NACKing read header),
// then a low-power read after the host changes the scenario. getEvent() puts the sensor back to sleep each time.
#include <Wire.h>
#include "Adafruit_SHTC3.h"

Adafruit_SHTC3 shtc3;

void show(const char *tag) {
  sensors_event_t humidity, temp;
  bool ok = shtc3.getEvent(&humidity, &temp);
  Serial.print(tag); Serial.print(' '); Serial.print(ok); Serial.print(' ');
  Serial.print(temp.temperature, 2); Serial.print(' '); Serial.println(humidity.relative_humidity, 2);
}

void setup() {
  Serial.begin(115200);
  Serial.print("begin "); Serial.println(shtc3.begin());
  show("a");
  Serial.println("ready1"); delay(20);
  shtc3.lowPowerMode(true);
  show("b");
  Serial.println("DP done");
}

void loop() {}
