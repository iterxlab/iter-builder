// ESP32：真实库整屏刷新。Adafruit SSD1306（Wire）、Adafruit ST7789（SPI）、LiquidCrystal_I2C、tone，以及冷启动
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <Adafruit_ST7789.h>
#include <LiquidCrystal_I2C.h>
#include <SPI.h>
#include <Wire.h>

Adafruit_SSD1306 oled(128, 64, &Wire, -1);
LiquidCrystal_I2C lcd(0x27, 16, 2);
Adafruit_ST7789 tft(&SPI, 12, 13, -1);

void setup() {
  Serial.begin(115200);
  Serial.println("boot");
  Wire.begin(8, 9);
  oled.begin(SSD1306_SWITCHCAPVCC, 0x3C);
  oled.clearDisplay();
  oled.fillRect(0, 0, 4, 4, SSD1306_WHITE);
  oled.display();
  lcd.init();
  lcd.backlight();
  lcd.print("esp lcd");
  SPI.begin(10, -1, 11, -1);
  tft.init(240, 320);
  tft.fillScreen(ST77XX_RED);
  tft.drawPixel(10, 20, ST77XX_WHITE);
  tone(5, 1500);
  Serial.println("ready");
}

void loop() { delay(10); }
