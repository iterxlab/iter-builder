// Adafruit MCP9808 Library 2.0.2 against the mcp9808 descriptor device (scripts/descriptor-pipeline step 3):
// begin() at 0x18 succeeds and at 0x19 fails; readTempC() after the first 250 ms conversion; a negative temperature;
// setResolution(0) (0.5 °C, 30 ms); shutdown() holds TA; wake() converts again. Each "ready<N>" lets the host set the temperature.
#include <Wire.h>
#include "Adafruit_MCP9808.h"

Adafruit_MCP9808 sensor;
Adafruit_MCP9808 absent;

void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) { Serial.print(tag); Serial.print(' '); Serial.println(sensor.readTempC(), 4); }

void setup() {
  Serial.begin(115200);
  Serial.print("begin "); Serial.print(sensor.begin(0x18)); Serial.print(' '); Serial.println(absent.begin(0x19));
  delay(300);
  show("t1");
  ready(1);
  delay(300);
  show("t2");
  sensor.setResolution(0);
  Serial.print("res "); Serial.println(sensor.getResolution());
  ready(2);
  delay(300);
  show("t3");
  sensor.shutdown();
  ready(3);
  delay(300);
  show("t4");
  sensor.wake();
  delay(40);
  show("t5");
  Serial.println("DP done");
}

void loop() {}
