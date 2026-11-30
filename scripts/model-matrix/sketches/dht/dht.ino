// model-matrix: Adafruit DHT sensor library 1.4.7 — examples/DHTtester core calls (DHT22 on G0).
#include "mm_pins.h"
#include <DHT.h>
DHT dht(MM_G0, DHT22);
void sample(const char *tag) {
  float h = dht.readHumidity();
  float t = dht.readTemperature();
  if (isnan(h) || isnan(t)) { Serial.print("MM "); Serial.print(tag); Serial.println(" nan nan"); return; }
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(t, 2); Serial.print(' '); Serial.println(h, 2);
}
void setup() {
  MM_BEGIN();
  dht.begin();
  delay(2200);          // DHT22 needs 2 s between reads (the library caches reads closer than that)
  sample("first");
  delay(2600);          // the runner changes the scene when it sees "MM first"
  sample("second");
  MM_DONE();
}
void loop() {}
