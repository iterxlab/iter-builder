// EEPROM 库：get/put 结构体、read/update/write 单字节；每次上电计数加一，断电重启后读回
#include <EEPROM.h>

struct Record {
  uint32_t magic;
  uint16_t boots;
  float scale;
};

void setup() {
  Serial.begin(115200);
  Record r;
  EEPROM.get(0, r);
  if (r.magic != 0xC0FFEE42UL) { r.magic = 0xC0FFEE42UL; r.boots = 0; r.scale = 1.5f; }
  r.boots++;
  EEPROM.put(0, r);
  byte preset = EEPROM.read(100);
  EEPROM.update(100, preset + 1);
  EEPROM.write(200, 0x5A);
  Serial.print("boots=");
  Serial.print(r.boots);
  Serial.print(" b100=");
  Serial.print(preset);
  Serial.print(" len=");
  Serial.println(EEPROM.length());
}

void loop() {}
