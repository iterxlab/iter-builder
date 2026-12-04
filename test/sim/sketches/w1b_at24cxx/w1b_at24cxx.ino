// Rob Tillaart I2C_EEPROM (1.9.4) against at24cxx I2C EEPROM models:
// - AT24C04 at 0x50/0x51 (1-byte word address, 16-byte page, multi-block cross-boundary write/read)
// - AT24C02 at 0x54 (1-byte word address, 8-byte page, raw Wire page-write rollover check)
// - AT24C256 at 0x52 (2-byte word address, 64-byte page, Acknowledge Polling, persist=true across power cycle)
// - AT24C32 at 0x53 (2-byte word address, 32-byte page, persist=false resets on power cycle)
#include <Wire.h>
#include <I2C_eeprom.h>

I2C_eeprom ee04(0x50, I2C_DEVICESIZE_24LC04);
I2C_eeprom ee256(0x52, I2C_DEVICESIZE_24LC256);
I2C_eeprom ee32(0x53, I2C_DEVICESIZE_24LC32);
I2C_eeprom ee02(0x54, I2C_DEVICESIZE_24LC02);

static void printBytes(const char *tag, const uint8_t *buf, uint8_t n) {
  Serial.print(tag);
  for (uint8_t i = 0; i < n; i++) {
    Serial.print(' ');
    Serial.print(buf[i]);
  }
  Serial.println();
}

void setup() {
  Serial.begin(115200);
  Wire.begin();

  bool c04 = ee04.begin();
  bool c256 = ee256.begin();
  bool c32 = ee32.begin();
  bool c02 = ee02.begin();
  Serial.print("conn "); Serial.print(c04); Serial.print(' '); Serial.print(c256);
  Serial.print(' '); Serial.print(c32); Serial.print(' '); Serial.println(c02);

  // 1. AT24C04: write 16 bytes crossing block 0 -> block 1 boundary (0x0F8..0x107)
  uint8_t w04[16];
  for (uint8_t i = 0; i < 16; i++) w04[i] = 0x20 + i;
  ee04.writeBlock(0x0F8, w04, 16);
  uint8_t r04[16] = {0};
  ee04.readBlock(0x0F8, r04, 16);
  printBytes("c04", r04, 16);

  // 2. AT24C02: raw Wire page write rollover inside 8-byte page (0x08..0x0F)
  // Starting at 0x0E and writing 4 bytes [0xA1, 0xA2, 0xA3, 0xA4]:
  // 0x0E=0xA1, 0x0F=0xA2, rollover -> 0x08=0xA3, 0x09=0xA4 (0x10 stays 0xFF).
  Wire.beginTransmission(0x54);
  Wire.write(0x0E);
  Wire.write(0xA1);
  Wire.write(0xA2);
  Wire.write(0xA3);
  Wire.write(0xA4);
  Wire.endTransmission();
  delay(6);
  uint8_t r02[10] = {0};
  ee02.readBlock(0x08, r02, 10);
  printBytes("roll", r02, 10);

  // 3. AT24C256 (persist=true) and AT24C32 (persist=false): 2-byte address, cross 64B/32B page boundary
  uint8_t w256[8] = {11, 22, 33, 44, 55, 66, 77, 88};
  ee256.writeBlock(0x013C, w256, 8);
  uint8_t w32[4] = {91, 92, 93, 94};
  ee32.writeBlock(0x001E, w32, 4);

  uint8_t r256a[8] = {0};
  ee256.readBlock(0x013C, r256a, 8);
  printBytes("p256a", r256a, 8);

  uint8_t r32a[4] = {0};
  ee32.readBlock(0x001E, r32a, 4);
  printBytes("p32a", r32a, 4);

  // Power-cycle ee256 and ee32 via host stimuli
  Serial.println("power_off");
  delay(10);
  Serial.print("off "); Serial.print(ee256.isConnected()); Serial.print(' '); Serial.println(ee32.isConnected());

  Serial.println("power_on");
  delay(10);
  Serial.print("on "); Serial.print(ee256.isConnected()); Serial.print(' '); Serial.println(ee32.isConnected());

  uint8_t r256b[8] = {0};
  ee256.readBlock(0x013C, r256b, 8);
  printBytes("p256b", r256b, 8);

  uint8_t r32b[4] = {0};
  ee32.readBlock(0x001E, r32b, 4);
  printBytes("p32b", r32b, 4);

  Serial.println("W1B done");
}

void loop() {}
