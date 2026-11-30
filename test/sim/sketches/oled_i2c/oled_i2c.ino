// 真实库：Adafruit SSD1306 走硬件 Wire，左上角画一个 4x4 实心块
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

Adafruit_SSD1306 oled(128, 64, &Wire, -1);

void setup() {
  Serial.begin(115200);
  if (!oled.begin(SSD1306_SWITCHCAPVCC, 0x3C)) { Serial.println("oled-fail"); return; }
  oled.clearDisplay();
  oled.fillRect(0, 0, 4, 4, SSD1306_WHITE);
  oled.display();
  Serial.println("oled-ok");
}

void loop() {}
