// AK09911 (AKM MS1526-E-01) with plain Wire, because Library Manager has no AK09911 driver: the datasheet sequence
// WIA1/WIA2 check at 0x0C (and absent at 0x0D), Fuse ROM access mode to read ASAX..ASAZ, power-down, single measurement,
// poll DRDY, read ST1..ST2 in one burst (auto increment 10H..18H), Hadj = H * (ASA/128 + 1) * 0.6 uT; then continuous mode 4.
#include <Wire.h>

const uint8_t A = 0x0C;
uint8_t asa[3];

void wr(uint8_t reg, uint8_t v) { Wire.beginTransmission(A); Wire.write(reg); Wire.write(v); Wire.endTransmission(); }
int rd(uint8_t addr, uint8_t reg, uint8_t *buf, uint8_t n) {
  Wire.beginTransmission(addr); Wire.write(reg); if (Wire.endTransmission(false) != 0) return 0;
  Wire.requestFrom(addr, n); for (uint8_t i = 0; i < n; i++) buf[i] = Wire.read(); return 1;
}
void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) {
  uint8_t st1 = 0; uint32_t t0 = millis();
  do { rd(A, 0x10, &st1, 1); } while (!(st1 & 1) && millis() - t0 < 200);
  uint8_t b[9]; rd(A, 0x10, b, 9);
  Serial.print(tag);
  for (int i = 0; i < 3; i++) {
    int16_t h = (int16_t)((b[2 + 2 * i] << 8) | b[1 + 2 * i]);
    Serial.print(' '); Serial.print(h); Serial.print(' '); Serial.print(h * (asa[i] / 128.0 + 1) * 0.6, 3);
  }
  Serial.print(' '); Serial.println(b[8]);
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  uint8_t wia[2] = {0, 0};
  int ok = rd(A, 0x00, wia, 2);
  // ESP32 Wire defers a repeated-start write, so probe the absent address with a complete write transaction
  Wire.beginTransmission(0x0D); int absent = Wire.endTransmission() == 0;
  Serial.print("begin "); Serial.print(ok && wia[0] == 0x48 && wia[1] == 0x05); Serial.print(' '); Serial.println(absent);
  wr(0x31, 0x1F); rd(A, 0x60, asa, 3); wr(0x31, 0x00); delay(1);
  Serial.print("asa "); Serial.print(asa[0]); Serial.print(' '); Serial.print(asa[1]); Serial.print(' '); Serial.println(asa[2]);
  wr(0x31, 0x01);
  show("m1");
  ready(1);
  wr(0x31, 0x08);
  show("m2");
  wr(0x31, 0x00);
  Serial.println("DP done");
}
void loop() {}
