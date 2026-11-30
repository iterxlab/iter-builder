// RobTillaart AS5600 0.6.7: wrong address (AS5600L default 0x40), raw / scaled angle, magnet status, ZPOS and MPOS, then power loss.
#include <Wire.h>
#include <AS5600.h>
AS5600 encoder;
AS5600L wrong(0x40);

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  Serial.println(wrong.begin() ? "wrong ack" : "wrong nack");
  Serial.println(encoder.begin() ? "begin ok" : "begin failed");
  Serial.print("first "); Serial.print(encoder.rawAngle()); Serial.print(' '); Serial.print(encoder.readAngle());
  Serial.print(' '); Serial.print(encoder.detectMagnet()); Serial.print(' '); Serial.print(encoder.magnetTooWeak());
  Serial.print(' '); Serial.print(encoder.magnetTooStrong()); Serial.print(' '); Serial.print(encoder.readAGC());
  Serial.print(' '); Serial.println(encoder.readMagnitude());
  encoder.setZPosition(512);
  Serial.print("zpos "); Serial.print(encoder.getZPosition()); Serial.print(' '); Serial.println(encoder.readAngle());
  encoder.setMPosition(512 + 2048);
  Serial.print("narrow "); Serial.print(encoder.getMPosition()); Serial.print(' '); Serial.println(encoder.readAngle());
  Serial.println("first done");
  delay(50);
  Serial.print("second "); Serial.print(encoder.rawAngle()); Serial.print(' '); Serial.print(encoder.readAngle());
  Serial.print(' '); Serial.println(encoder.magnetTooWeak());
  Serial.println("second done");
  delay(50);
  Serial.print("off "); Serial.print(encoder.isConnected()); Serial.print(' '); Serial.print(encoder.readAngle());
  Serial.print(' '); Serial.println(encoder.lastError());
  Serial.println("CM done");
}

void loop() {}
