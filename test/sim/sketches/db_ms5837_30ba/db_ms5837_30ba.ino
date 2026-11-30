// BlueRobotics MS5837 Library 1.1.1 against the ms5837-30ba descriptor device (scripts/descriptor-pipeline step 3):
// init() (reset, PROM words 0..6, CRC-4 check), setModel(MS5837_30BA), read() at OSR 8192; "ready<N>" lets the host inject new values.
#include <Wire.h>
#include "MS5837.h"

MS5837 sensor;

void show(const char *tag) {
  sensor.read();
  Serial.print(tag); Serial.print(' '); Serial.print(sensor.temperature(), 2); Serial.print(' '); Serial.println(sensor.pressure(), 2);
}
void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }

void setup() {
  Serial.begin(115200);
  Wire.begin();
  Serial.print("begin "); Serial.println(sensor.init());
  sensor.setModel(MS5837::MS5837_30BA);
  show("a");
  ready(1);
  show("b");
  ready(2);
  show("c");
  Serial.println("DP done");
}

void loop() {}
