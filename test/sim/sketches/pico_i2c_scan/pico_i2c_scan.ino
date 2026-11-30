// RP2040 I2C 扫描：arduino-pico 的零长度写（beginTransmission + endTransmission，不写字节）不走 I2C 外设，
// 而是 SIO 直接翻 SDA/SCL 发地址、读应答位（Wire.cpp _probe）；Wire（GP4/GP5）与 Wire1（GP2/GP3）各扫一遍
#include <Wire.h>
static void scan(TwoWire &bus, const char *name) {
  Serial.print(name);
  Serial.print(":");
  for (uint8_t addr = 1; addr < 127; addr++) {
    bus.beginTransmission(addr);
    if (bus.endTransmission() == 0) {
      Serial.print(" 0x");
      Serial.print(addr, HEX);
    }
  }
  Serial.println();
}
void setup() {
  Serial.begin(115200);
  delay(50);
  Wire.setSDA(4);
  Wire.setSCL(5);
  Wire.begin();
  Wire1.setSDA(2);
  Wire1.setSCL(3);
  Wire1.begin();
  scan(Wire, "Wire");
  scan(Wire1, "Wire1");
  Serial.println("scan done");
}
void loop() { delay(100); }
