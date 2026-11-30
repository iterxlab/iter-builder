// Adafruit ST7735 and ST7789 Library 1.12.0 on a 1.47" 172x320 ST7789V3 module (init(172, 320): column start 34).
#include <SPI.h>
#include <Adafruit_ST7789.h>
Adafruit_ST7789 display(&SPI, 10, 7, 3);

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  SPI.begin(4, 5, 6, 10);
#endif
  display.init(172, 320);
  display.drawPixel(0, 0, 0xF800);
  display.drawPixel(171, 0, 0x07E0);
  display.drawPixel(0, 319, 0x001F);
  display.drawPixel(171, 319, 0xFFFF);
  display.setTextColor(0xFFE0);
  display.setTextSize(2);
  display.setCursor(20, 100);
  display.print("V3");
  delay(50);
  Serial.println("CM done");
}

void loop() {}
