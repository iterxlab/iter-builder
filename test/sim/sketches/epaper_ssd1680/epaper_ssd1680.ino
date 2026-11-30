// 裸 SPI 按 SSD1680 手册流程：软复位、设窗口、写黑白 RAM、激活刷新并等 BUSY，第一字节写 0x00 其余 0xFF
#include <SPI.h>

const int CS = 10, DC = 9, RST = 8, BUSY = 7;

void cmd(uint8_t c) { digitalWrite(DC, LOW); digitalWrite(CS, LOW); SPI.transfer(c); digitalWrite(CS, HIGH); }
void dat(uint8_t d) { digitalWrite(DC, HIGH); digitalWrite(CS, LOW); SPI.transfer(d); digitalWrite(CS, HIGH); }
void waitBusy() { while (digitalRead(BUSY) == HIGH) {} }

void setup() {
  Serial.begin(115200);
  pinMode(CS, OUTPUT); pinMode(DC, OUTPUT); pinMode(RST, OUTPUT); pinMode(BUSY, INPUT);
  digitalWrite(CS, HIGH);
  SPI.begin();
  digitalWrite(RST, LOW); delay(2); digitalWrite(RST, HIGH); delay(2);
  cmd(0x12); waitBusy();
  cmd(0x11); dat(0x03);
  cmd(0x44); dat(0); dat(15);
  cmd(0x45); dat(0); dat(0); dat(249); dat(0);
  cmd(0x4E); dat(0);
  cmd(0x4F); dat(0); dat(0);
  cmd(0x24);
  for (long i = 0; i < 16L * 250; i++) dat(i == 0 ? 0x00 : 0xFF);
  cmd(0x22); dat(0xF7);
  cmd(0x20);
  Serial.println("before-refresh");
  waitBusy();
  Serial.println("after-refresh");
  cmd(0x10); dat(0x01);
}

void loop() {}
