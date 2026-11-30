/*
 * [INPUT]: HLK-LD2450 library 1.1.0 (RBEGamer) on ESP32-C3 Serial1 at 256000 8N1 (RX GPIO7, TX GPIO6).
 * [OUTPUT]: target 1 as the library reads it (it casts X/Y/speed to two's-complement int16) and as the LD2450 protocol V1.03 defines them
 *           (sign-magnitude: top bit 1 = positive), the resolution and the valid flag; target 2 validity; ends with "LD2450 done".
 * [POS]: Real firmware fixture for ld2450.firmware.test.mjs.
 */
#include <LD2450.h>

LD2450 radar;

long protocolValue(int16_t libraryValue) {
  uint16_t raw = (uint16_t)libraryValue;
  return (raw & 0x8000) ? (long)(raw & 0x7FFF) : -(long)raw;
}

void setup() {
  Serial.begin(115200);
  Serial1.begin(LD2450_SERIAL_SPEED, SERIAL_8N1, 7, 6);
  radar.begin(Serial1, true);
  delay(250);
  int got = 0; uint32_t t = millis();
  while (got <= 0 && millis() - t < 2000) got = radar.read();
  LD2450::RadarTarget a = radar.getTarget(0), b = radar.getTarget(1);
  Serial.print("lib "); Serial.print(a.x); Serial.print(' '); Serial.print(a.y); Serial.print(' '); Serial.print(a.speed); Serial.print(' ');
  Serial.print(a.resolution); Serial.print(' '); Serial.println(a.valid);
  Serial.print("protocol "); Serial.print(protocolValue(a.x)); Serial.print(' '); Serial.print(protocolValue(a.y)); Serial.print(' ');
  Serial.println(protocolValue(a.speed));
  Serial.print("second "); Serial.println(b.valid);
  Serial.println("LD2450 done");
}

void loop() {}
