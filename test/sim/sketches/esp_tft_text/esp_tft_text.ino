// TFT_eSPI 屏上文字：print（GLCD 放大 2 倍、换行）、drawString（字库 2/4、居中基准、自由字体）、drawNumber，
// 画进 sprite 的字（看不见，如实报告），清屏后重画。屏的配置经构建属性给出（USER_SETUP_LOADED 等，见 firmware.test.mjs）。
#include <TFT_eSPI.h>

TFT_eSPI tft;
TFT_eSprite spr = TFT_eSprite(&tft);

void setup() {
  Serial.begin(115200);
  tft.init();
  tft.fillScreen(TFT_BLACK);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  tft.setTextSize(2);
  tft.setCursor(0, 0);
  tft.print("Score: ");
  tft.println(3);
  tft.print("Lives");
  tft.setTextSize(1);
  tft.setTextColor(TFT_YELLOW);
  tft.drawString("GAME OVER", 10, 60, 4);
  tft.setTextDatum(MC_DATUM);
  tft.drawNumber(42, 120, 120, 2);
  tft.setTextDatum(TL_DATUM);
  tft.setFreeFont(&FreeSans9pt7b);
  tft.drawString("Free", 10, 150);
  tft.setTextFont(1);
  spr.createSprite(60, 10);
  spr.drawString("hidden", 0, 0, 1);
  spr.pushSprite(0, 200);
  Serial.println("tft-text-1");
  delay(1000);
  tft.fillScreen(TFT_BLACK);
  tft.setTextColor(TFT_GREEN);
  tft.drawString("Bye", 0, 0, 2);
  Serial.println("tft-text-2");
}

void loop() { delay(100); }
