// 硬件 SPI 接两只没有模型的器件（CS D10、D7），由 spi-monitor 兜底：按 CS 归属事务、记 MCU 的 SPI 模式与线上位序、MISO 回固定字节
#include <SPI.h>

const int CS_A = 10, CS_B = 7;

void setup() {
  Serial.begin(115200);
  pinMode(CS_A, OUTPUT); pinMode(CS_B, OUTPUT);
  digitalWrite(CS_A, HIGH); digitalWrite(CS_B, HIGH);
  SPI.begin();

  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE3));
  digitalWrite(CS_A, LOW);
  SPI.transfer(0x9F);
  uint8_t id = SPI.transfer(0x00);
  digitalWrite(CS_A, HIGH);
  SPI.endTransaction();

  SPI.beginTransaction(SPISettings(1000000, LSBFIRST, SPI_MODE0));
  digitalWrite(CS_B, LOW);
  uint8_t lsb = SPI.transfer(0x01);  // 线上先出最低位：总线看到 0x80
  digitalWrite(CS_B, HIGH);
  SPI.endTransaction();

  Serial.print("id="); Serial.println(id, HEX);
  Serial.print("lsb="); Serial.println(lsb, HEX);
}

void loop() {}
