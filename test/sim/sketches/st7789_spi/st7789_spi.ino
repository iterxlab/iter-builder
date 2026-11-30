// 真实库：Adafruit ST7789 走硬件 SPI，全屏红色后在 (10,20) 画一个白点
#include <Adafruit_GFX.h>
#include <Adafruit_ST7789.h>
#include <SPI.h>

Adafruit_ST7789 tft(10, 9, 8);

void setup() {
  Serial.begin(115200);
  tft.init(240, 320);
  tft.setRotation(0);
  tft.fillScreen(ST77XX_RED);
  tft.drawPixel(10, 20, ST77XX_WHITE);
  Serial.println("tft-ok");
}

void loop() {}
