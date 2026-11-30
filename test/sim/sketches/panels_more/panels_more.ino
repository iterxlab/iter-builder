// 验证常用板上的另外三类面板：MD_MAX72XX（shiftOut 位翻转，两片 MAX7219 级联；LedControl 依赖 avr/pgmspace.h，在 ESP32 上编不过）、LiquidCrystal 四线并口、裸 SPI 写 SSD1680 并等 BUSY。引脚按家族分开
#include <LiquidCrystal.h>
#include <MD_MAX72xx.h>
#include <SPI.h>

#if defined(ARDUINO_ARCH_RP2040)
MD_MAX72XX matrix(MD_MAX72XX::GENERIC_HW, 2, 3, 4, 2);
LiquidCrystal par(6, 7, 8, 9, 10, 11);
const int CS = 17, DC = 20, RST = 21, BUSY_PIN = 22;
void beginSpi() { SPI.setTX(19); SPI.setSCK(18); SPI.begin(); }
#define LOG Serial1
#else
MD_MAX72XX matrix(MD_MAX72XX::GENERIC_HW, 2, 18, 19, 2);
LiquidCrystal par(4, 5, 6, 7, 8, 9);
const int CS = 12, DC = 13, RST = 14, BUSY_PIN = 15;
void beginSpi() { SPI.begin(10, -1, 11, -1); }
#define LOG Serial
#endif

void cmd(uint8_t c) { digitalWrite(DC, LOW); digitalWrite(CS, LOW); SPI.transfer(c); digitalWrite(CS, HIGH); }
void dat(uint8_t d) { digitalWrite(DC, HIGH); digitalWrite(CS, LOW); SPI.transfer(d); digitalWrite(CS, HIGH); }
void waitBusy() { while (digitalRead(BUSY_PIN) == HIGH) { delay(1); } }

void setup() {
  LOG.begin(115200);
  matrix.begin();
  matrix.control(0, MD_MAX72XX::INTENSITY, 3);
  matrix.control(1, MD_MAX72XX::INTENSITY, 4);
  matrix.setRow(0, 0, 0b10101010);
  matrix.setRow(1, 7, 0b00001111);
  par.begin(16, 2);
  par.print("parallel");
  par.setCursor(3, 1);
  par.print("line2");
  pinMode(CS, OUTPUT); pinMode(DC, OUTPUT); pinMode(RST, OUTPUT); pinMode(BUSY_PIN, INPUT);
  digitalWrite(CS, HIGH);
  beginSpi();
  SPI.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
  digitalWrite(RST, LOW); delay(2); digitalWrite(RST, HIGH); delay(2);
  cmd(0x12); waitBusy();
  cmd(0x11); dat(0x03);
  cmd(0x44); dat(0); dat(15);
  cmd(0x45); dat(0); dat(0); dat(249); dat(0);
  cmd(0x4E); dat(0);
  cmd(0x4F); dat(0); dat(0);
  cmd(0x24);
  for (int i = 0; i < 40; i++) dat(i == 0 ? 0x00 : 0xFF);
  cmd(0x22); dat(0xF7);
  cmd(0x20);
  LOG.println("before-refresh");
  waitBusy();
  LOG.println("after-refresh");
  LOG.println("ready");
}

void loop() {}
