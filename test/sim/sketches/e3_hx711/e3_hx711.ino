// Rob Tillaart HX711: real serial reads and a powered-off ready timeout.
#include <HX711.h>
HX711 scale;

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  const bool fast = true;
#else
  const bool fast = false;
#endif
  scale.begin(3, 2, fast, false);
  if (scale.wait_ready_timeout(60, 1)) return;
  Serial.println("not ready");
  if (!scale.wait_ready_timeout(1000, 1)) return;
  const long first = (long)scale.read();
  Serial.print("first "); Serial.println(first);
  delay(220);
  if (!scale.wait_ready_timeout(200, 1)) return;
  const long second = (long)scale.read();
  Serial.print("second "); Serial.println(second);
  Serial.println("E3 done");
}

void loop() {}