// RP2040：零长度探测（SIO 直接翻引脚）之后紧接一笔正常写（I2C 外设）；设备每笔事务只应收到一次
#include <Wire.h>
void setup() {
  Serial.begin(115200);
  delay(50);
  Wire.setSDA(4);
  Wire.setSCL(5);
  Wire.begin();
  Wire.beginTransmission(0x3c);
  Serial.print("probe=");
  Serial.println(Wire.endTransmission());
  Wire.beginTransmission(0x3c);
  Wire.write(0x10);
  Wire.write(0x55);
  Serial.print("write=");
  Serial.println(Wire.endTransmission());
  Serial.println("done");
}
void loop() { delay(100); }
