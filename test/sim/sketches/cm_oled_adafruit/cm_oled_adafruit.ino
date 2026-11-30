// Adafruit SSD1306 2.5.17 (the library most SSD1315 / SSD1309 modules ship with): a wrong address first, then pixels and text.
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
Adafruit_SSD1306 display(128, 64, &Wire, -1);

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#endif
  // begin() reports only its buffer allocation; whether 0x3D answered is a bus fact checked by the test.
  display.begin(SSD1306_SWITCHCAPVCC, 0x3D);
  display.clearDisplay();
  display.drawPixel(64, 32, SSD1306_WHITE);
  display.display();
  display.begin(SSD1306_SWITCHCAPVCC, 0x3C);
  display.clearDisplay();
  display.drawPixel(0, 0, SSD1306_WHITE);
  display.drawPixel(127, 63, SSD1306_WHITE);
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(40, 28);
  display.print("OLED");
  display.display();
  Serial.println("CM done");
}

void loop() {}
