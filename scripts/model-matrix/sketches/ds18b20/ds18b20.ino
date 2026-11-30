// model-matrix: DallasTemperature 4.0.6 + OneWire 2.3.8 — examples/Single core calls (search, setResolution, requestTemperatures).
#include "mm_pins.h"
#include <OneWire.h>
#include <DallasTemperature.h>
OneWire wire(MM_G0);
DallasTemperature sensors(&wire);
DeviceAddress addr;
void sample(const char *tag) {
  sensors.requestTemperatures();
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.println(sensors.getTempC(addr), 4);
}
void setup() {
  MM_BEGIN();
  sensors.begin();
  Serial.print("MM count "); Serial.println(sensors.getDeviceCount());
  if (!sensors.getAddress(addr, 0)) { MM_FAIL("getAddress"); return; }
  Serial.print("MM rom ");
  for (uint8_t i = 0; i < 8; i++) { if (addr[i] < 16) Serial.print('0'); Serial.print(addr[i], HEX); }
  Serial.println();
  sensors.setResolution(addr, 11);
  Serial.print("MM resolution "); Serial.println(sensors.getResolution(addr));
  sample("first");
  delay(100);  // the runner changes the scene when it sees "MM first"
  sample("second");
  MM_DONE();
}
void loop() {}
