// Decode UART NMEA through TinyGPSPlus. A stale fix is not evidence of a new sentence.
#include <TinyGPS++.h>
#ifdef ARDUINO_ARCH_ESP32
#define gpsPort Serial1
#else
#include <SoftwareSerial.h>
SoftwareSerial gpsPort(7, 6);
#endif
TinyGPSPlus gps;

void drain() {
  while (gpsPort.available()) gps.encode(gpsPort.read());
}

bool sample(const char *tag) {
  unsigned long start = millis();
  while (millis() - start < 2600) {
    drain();
    if (gps.location.isUpdated() && gps.location.isValid() && gps.date.isValid()) {
      Serial.print(tag); Serial.print(' ');
      Serial.print(gps.location.lat(), 5); Serial.print(' ');
      Serial.print(gps.location.lng(), 5); Serial.print(' ');
      Serial.print(gps.date.year()); Serial.print(' ');
      Serial.print(gps.date.month()); Serial.print(' ');
      Serial.print(gps.date.day()); Serial.print(' ');
      Serial.println(gps.time.second());
      return true;
    }
    delay(1);
  }
  return false;
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  gpsPort.begin(9600, SERIAL_8N1, 7, 6);
#else
  gpsPort.begin(9600);
#endif
  if (!sample("first")) return;
  delay(120);
  drain();
  const uint32_t before = gps.charsProcessed();
  const unsigned long start = millis();
  while (millis() - start < 1150) {
    drain();
    delay(1);
  }
  Serial.print("off "); Serial.println(gps.charsProcessed() - before);
  if (!sample("restored")) return;
  Serial.println("E3 done");
}

void loop() {}