// Adafruit AHTX0: reset and initialize, or report when the library rejects initialization.
#include <Wire.h>
#include <Adafruit_AHTX0.h>
Adafruit_AHTX0 aht;

bool sample(const char *tag) {
  sensors_event_t humidity, temperature;
  if (!aht.getEvent(&humidity, &temperature)) return false;
  Serial.print(tag); Serial.print(' ');
  Serial.print(temperature.temperature, 4); Serial.print(' ');
  Serial.println(humidity.relative_humidity, 4);
  return true;
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  if (aht.begin(&Wire, 0, 0x39)) return;
  if (!aht.begin(&Wire, 0, 0x38)) {
    Serial.println("aht init rejected");
    Serial.println("E3 done");
    return;
  }
  if (!sample("first")) return;
  delay(120);
  if (!sample("second")) return;
  Serial.println("E3 done");
}

void loop() {}