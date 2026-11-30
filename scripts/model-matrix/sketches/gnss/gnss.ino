// model-matrix: TinyGPSPlus 1.0.3 — examples/DeviceExample core calls (NMEA at 9600 on RX1/TX1).
#include "mm_pins.h"
#include <TinyGPS++.h>
MM_UART_DECLARE();
TinyGPSPlus gps;
bool sample(const char *tag) {
  unsigned long start = millis();
  bool loc = false, alt = false, sat = false;
  while (millis() - start < 3000) {
    while (mmPort.available()) gps.encode(mmPort.read());
    if (gps.location.isUpdated()) loc = true;
    if (gps.altitude.isUpdated()) alt = true;
    if (gps.satellites.isUpdated()) sat = true;
    if (loc && alt && sat && gps.date.isValid()) {
      Serial.print("MM "); Serial.print(tag); Serial.print(' ');
      Serial.print(gps.location.lat(), 6); Serial.print(' ');
      Serial.print(gps.location.lng(), 6); Serial.print(' ');
      Serial.print(gps.altitude.meters(), 2); Serial.print(' ');
      Serial.print(gps.satellites.value()); Serial.print(' ');
      Serial.print(gps.date.year()); Serial.print(' ');
      Serial.print(gps.date.month()); Serial.print(' ');
      Serial.println(gps.date.day());
      return true;
    }
    delay(1);
  }
  return false;
}
void setup() {
  MM_BEGIN();
  MM_UART_BEGIN(9600);
  if (!sample("first")) { MM_FAIL("no first fix"); return; }
  delay(1200);  // the runner changes the scene when it sees "MM first"; skip the epoch already in flight
  while (mmPort.available()) mmPort.read();
  gps.location.lat(); gps.altitude.meters(); gps.satellites.value();  // clear the updated flags
  if (!sample("second")) { MM_FAIL("no second fix"); return; }
  MM_DONE();
}
void loop() {}
