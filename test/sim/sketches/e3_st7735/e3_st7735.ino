// Real Adafruit panel driver, small edge writes, then a display power cycle.
#include <SPI.h>
#include <Adafruit_ST7735.h>
Adafruit_ST7735 display(&SPI, 10, 7, 3);

void initialize() { display.initR(INITR_BLACKTAB); }

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  SPI.begin(4, 5, 6, 10);
#endif
  initialize();
  display.drawPixel(0, 0, 0xF800);
  display.drawPixel(127, 159, 0x07E0);
  display.drawPixel(display.width(), display.height(), 0xFFFF);
  delay(80);
  Serial.println("painted");
  delay(110);
  display.drawPixel(12, 12, 0xF81F);
  Serial.println("off attempt");
  delay(110);
  initialize();
  display.drawPixel(127, 0, 0x001F);
  display.drawPixel(0, 159, 0xFFFF);
  delay(80);
  Serial.println("E3 done");
}

void loop() {}