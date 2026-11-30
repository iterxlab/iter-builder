// ST7789 走硬件 SPI1（寄存器命令手写：Adafruit ST77xx 在 STM32duino 3.0 上缺 wiring_private.h 编不过）；真实库 Adafruit SSD1306 走硬件 I2C1
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <SPI.h>
#include <Wire.h>

const int TFT_CS = PA4;
const int TFT_DC = PB0;
const int TFT_RST = PB1;

Adafruit_SSD1306 oled(128, 64, &Wire, -1);

void command(uint8_t code) {
  digitalWrite(TFT_DC, LOW);
  digitalWrite(TFT_CS, LOW);
  SPI.transfer(code);
  digitalWrite(TFT_CS, HIGH);
}

void window(uint16_t x0, uint16_t y0, uint16_t x1, uint16_t y1) {
  command(0x2A);
  digitalWrite(TFT_DC, HIGH);
  digitalWrite(TFT_CS, LOW);
  SPI.transfer16(x0);
  SPI.transfer16(x1);
  digitalWrite(TFT_CS, HIGH);
  command(0x2B);
  digitalWrite(TFT_DC, HIGH);
  digitalWrite(TFT_CS, LOW);
  SPI.transfer16(y0);
  SPI.transfer16(y1);
  digitalWrite(TFT_CS, HIGH);
  command(0x2C);
}

void fill(uint16_t x0, uint16_t y0, uint16_t x1, uint16_t y1, uint16_t color) {
  window(x0, y0, x1, y1);
  digitalWrite(TFT_DC, HIGH);
  digitalWrite(TFT_CS, LOW);
  for (uint32_t n = uint32_t(x1 - x0 + 1) * (y1 - y0 + 1); n > 0; n--) SPI.transfer16(color);
  digitalWrite(TFT_CS, HIGH);
}

void setup() {
  Serial.begin(115200);
  pinMode(TFT_CS, OUTPUT);
  pinMode(TFT_DC, OUTPUT);
  pinMode(TFT_RST, OUTPUT);
  digitalWrite(TFT_CS, HIGH);
  digitalWrite(TFT_RST, HIGH);
  SPI.begin();
  SPI.beginTransaction(SPISettings(8000000, MSBFIRST, SPI_MODE0));
  command(0x11);
  command(0x3A);
  digitalWrite(TFT_DC, HIGH);
  digitalWrite(TFT_CS, LOW);
  SPI.transfer(0x55);
  digitalWrite(TFT_CS, HIGH);
  command(0x29);
  fill(0, 0, 239, 319, 0xF800);
  fill(10, 20, 10, 20, 0xFFFF);
  SPI.endTransaction();
  Serial.println("tft-ok");
  if (!oled.begin(SSD1306_SWITCHCAPVCC, 0x3C)) { Serial.println("oled-fail"); return; }
  oled.clearDisplay();
  oled.fillRect(0, 0, 4, 4, SSD1306_WHITE);
  oled.display();
  Serial.println("oled-ok");
}

void loop() {}
