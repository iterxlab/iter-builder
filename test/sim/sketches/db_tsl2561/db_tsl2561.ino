// Adafruit TSL2561 1.1.3 against the tsl2561 device: begin() at 0x39 (its ID check reads with a data byte, Send Byte protocol),
// absent at 0x29; getLuminosity() powers up, waits 450 ms (402 ms integration), reads both channels with Read Word, powers down;
// then 101 ms with 16x gain. "ready<N>" lets the host change the light.
#include <Wire.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_TSL2561_U.h>

Adafruit_TSL2561_Unified tsl(TSL2561_ADDR_FLOAT, 1);
Adafruit_TSL2561_Unified absent(TSL2561_ADDR_LOW, 2);

void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) {
  uint16_t bb, ir; tsl.getLuminosity(&bb, &ir);
  Serial.print(tag); Serial.print(' '); Serial.print(bb); Serial.print(' '); Serial.println(ir);
}

void setup() {
  Serial.begin(115200);
  Serial.print("begin "); Serial.print(tsl.begin()); Serial.print(' '); Serial.println(absent.begin());
  tsl.setIntegrationTime(TSL2561_INTEGRATIONTIME_402MS); tsl.setGain(TSL2561_GAIN_1X);
  show("m1");
  ready(1);
  tsl.setIntegrationTime(TSL2561_INTEGRATIONTIME_101MS); tsl.setGain(TSL2561_GAIN_16X);
  show("m2");
  Serial.println("DP done");
}
void loop() {}
