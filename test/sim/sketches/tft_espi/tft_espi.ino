// 验证链接审计：真实 TFT_eSPI 直接写 SPI 外设寄存器，绕开 Arduino SPI HAL；固件照常跑完，屏幕收不到任何数据，所以必须被报出来
#include <TFT_eSPI.h>

TFT_eSPI tft;

void setup() {
  Serial.begin(115200);
  tft.init();
  tft.fillScreen(TFT_RED);
  Serial.println("tft-done");
}

void loop() { delay(100); }
