// RevEng PAJ7620 1.5.0: wake-up and part ID check in begin(), initialisation tables, gesture polling, disable, then power loss.
#include <RevEng_PAJ7620.h>
RevEng_PAJ7620 sensor;

int waitGesture(unsigned long ms) {
  unsigned long start = millis();
  while (millis() - start < ms) {
    Gesture g = sensor.readGesture();
    if (g != GES_NONE) return g;
    delay(20);
  }
  return GES_NONE;
}

void setup() {
  Serial.begin(115200);
  if (!sensor.begin()) {
    Serial.println("begin failed");
    Serial.println("CM done");
    return;
  }
  Serial.println("begin ok");
  Serial.println("ready");
  Serial.print("gesture "); Serial.println(waitGesture(1000));
  Serial.println("first done");
  Serial.print("gesture2 "); Serial.println(waitGesture(1000));
  sensor.disable();
  Serial.println("disabled");
  Serial.print("gesture3 "); Serial.println(waitGesture(300));
  Serial.println("second done");
  delay(20);
  Serial.print("off "); Serial.println(waitGesture(100));
  Serial.println("CM done");
}

void loop() {}
