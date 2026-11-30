// model-matrix: ClosedCube HDC1080 1.3.2 — examples/hdc1080demo core calls (IDs, serial, T/RH, setResolution).
#include "mm_pins.h"
#include <Wire.h>
#include <ClosedCube_HDC1080.h>
ClosedCube_HDC1080 hdc;
void sample(const char *tag) {
  double t = hdc.readTemperature();
  double h = hdc.readHumidity();
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(t, 4); Serial.print(' '); Serial.println(h, 4);
}
void setup() {
  MM_BEGIN();
  hdc.begin(0x40);
  Serial.print("MM ids "); Serial.print(hdc.readManufacturerId(), HEX); Serial.print(' '); Serial.println(hdc.readDeviceId(), HEX);
  HDC1080_SerialNumber sn = hdc.readSerialNumber();
  Serial.print("MM serial "); Serial.print(sn.serialFirst, HEX); Serial.print(' '); Serial.print(sn.serialMid, HEX); Serial.print(' '); Serial.println(sn.serialLast, HEX);
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  hdc.setResolution(HDC1080_RESOLUTION_11BIT, HDC1080_RESOLUTION_11BIT);
  sample("third");
  MM_DONE();
}
void loop() {}
