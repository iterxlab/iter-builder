// Real Adafruit panel driver, small edge writes, then a display power cycle.
#include <SPI.h>
#include <Adafruit_GC9A01A.h>
Adafruit_GC9A01A display(&SPI, 7, 10, 3);

void initialize() { display.begin(); }

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  SPI.begin(4, 5, 6, 10);
#endif
  initialize();
  display.drawPixel(0, 120, 0xF800);
  display.drawPixel(239, 120, 0x07E0);
  display.drawPixel(display.width(), display.height(), 0xFFFF);
  delay(80);
  Serial.println("painted");
  delay(110);
  display.drawPixel(12, 12, 0xF81F);
  Serial.println("off attempt");
  delay(110);
  initialize();
  display.drawPixel(120, 0, 0x001F);
  display.drawPixel(120, 239, 0xFFFF);
  delay(80);
  Serial.println("E3 done");
}

void loop() {}