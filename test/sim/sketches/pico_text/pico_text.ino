// RP2040（Pico）屏上文字：与 esp_text 同一段绘制（Adafruit SSD1306 0x3C 与 U8g2 全缓冲 0x3D 共用 Wire 的 GP4/GP5），
// 文字经 RP2040 替身的 BKPT 通道上报为“文字 + 坐标 + 字号”，像素照常经 rp2040js 的 I2C 进各自的屏
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <U8g2lib.h>

Adafruit_SSD1306 oled(128, 64, &Wire, -1);
U8G2_SSD1306_128X64_NONAME_F_HW_I2C u8g2(U8G2_R0, U8X8_PIN_NONE);
int score = 0;

static void drawScore() {
  oled.setTextSize(1);
  oled.setTextColor(SSD1306_WHITE, SSD1306_BLACK);
  oled.setCursor(0, 0);
  oled.print("Score: ");
  oled.print(score);
  oled.display();
}

void setup() {
  Serial.begin(115200);
  Wire.setSDA(4);
  Wire.setSCL(5);
  Wire.begin();
  oled.begin(SSD1306_SWITCHCAPVCC, 0x3C);
  oled.clearDisplay();
  oled.setTextSize(2);
  oled.setTextColor(SSD1306_WHITE);
  oled.setCursor(10, 20);
  oled.print("GAME OVER");
  drawScore();
  u8g2.setI2CAddress(0x3D * 2);
  u8g2.begin();
  u8g2.clearBuffer();
  u8g2.setFont(u8g2_font_6x10_tf);
  u8g2.drawStr(0, 10, "Hello U8g2");
  u8g2.setCursor(0, 30);
  u8g2.print("T=");
  u8g2.print(21);
  u8g2.sendBuffer();
  Serial.println("drawn");
}

void loop() {
  delay(200);
  if (score < 3) {
    score++;
    drawScore();
    if (score == 3) Serial.println("final");
  }
}
