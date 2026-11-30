// Adafruit TCS34725 1.4.4: wrong address, ID check, raw data through the library (command 0x80 | reg, TYPE 00)
// and through an auto-increment block read (0xA0 | 0x14), a gain change, the clear-channel interrupt on INT, then power loss.
#include <Wire.h>
#include <Adafruit_TCS34725.h>
const int INT_PIN = 2;
Adafruit_TCS34725 tcs(TCS34725_INTEGRATIONTIME_24MS, TCS34725_GAIN_16X);

void rawBlock(const char *tag) {
  Wire.beginTransmission(0x29);
  Wire.write(0xA0 | 0x14);
  Wire.endTransmission(false);
  Wire.requestFrom(0x29, 8);
  uint16_t v[4];
  for (int i = 0; i < 4; i++) { uint16_t lo = Wire.read(); uint16_t hi = Wire.read(); v[i] = lo | (hi << 8); }
  Serial.print(tag); for (int i = 0; i < 4; i++) { Serial.print(' '); Serial.print(v[i]); } Serial.println();
}

void library(const char *tag) {
  uint16_t r, g, b, c;
  tcs.getRawData(&r, &g, &b, &c);
  Serial.print(tag); Serial.print(' '); Serial.print(c); Serial.print(' '); Serial.print(r);
  Serial.print(' '); Serial.print(g); Serial.print(' '); Serial.println(b);
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  pinMode(INT_PIN, INPUT);
  Serial.println(tcs.begin(0x39, &Wire) ? "wrong ack" : "wrong nack");
  Serial.println(tcs.begin(0x29, &Wire) ? "begin ok" : "begin failed");
  Serial.print("id "); Serial.println(tcs.read8(TCS34725_ID), HEX);
  delay(30);
  library("lib");
  rawBlock("raw");
  tcs.setGain(TCS34725_GAIN_4X);
  delay(60);
  rawBlock("gain4");
  // PERS = 1: an interrupt needs one clear value outside [AILT, AIHT] (the library has no setter for it).
  Wire.beginTransmission(0x29); Wire.write(0x80 | 0x0C); Wire.write(0x01); Wire.endTransmission();
  tcs.setIntLimits(100, 1000);
  tcs.setInterrupt(true);
  delay(60);
  Serial.print("int "); Serial.print(digitalRead(INT_PIN)); Serial.print(' '); Serial.println(tcs.read8(TCS34725_STATUS), HEX);
  tcs.setIntLimits(100, 3000);
  tcs.clearInterrupt();
  delay(60);
  Serial.print("cleared "); Serial.print(digitalRead(INT_PIN)); Serial.print(' '); Serial.println(tcs.read8(TCS34725_STATUS), HEX);
  Serial.println("first done");
  delay(20);
  library("off");
  Serial.println("CM done");
}

void loop() {}
