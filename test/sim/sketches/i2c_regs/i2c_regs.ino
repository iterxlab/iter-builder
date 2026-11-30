// 裸 Wire：有器件 ACK、无器件 NACK，写指针后连读寄存器，验证 I2C 事务的两个方向
#include <Wire.h>

void setup() {
  Serial.begin(115200);
  Wire.begin();
  Wire.beginTransmission(0x68);
  Serial.print("ack68=");
  Serial.println(Wire.endTransmission());
  Wire.beginTransmission(0x20);
  Serial.print("ack20=");
  Serial.println(Wire.endTransmission());
  Wire.beginTransmission(0x68);
  Wire.write(0x75);
  Wire.endTransmission(false);
  Wire.requestFrom(0x68, 2);
  Serial.print("who=");
  Serial.print(Wire.read(), HEX);
  Serial.print(" next=");
  Serial.println(Wire.read(), HEX);
  Wire.beginTransmission(0x68);
  Wire.write(0x10);
  Wire.write(0xAB);
  Wire.endTransmission();
}

void loop() {}
