// U8g2 2.36.19 SSD1309 128x64 NONAME0 page buffer: a draw to the wrong address first, then edge pixels and one text run.
#include <U8g2lib.h>
#ifdef ARDUINO_ARCH_ESP32
U8G2_SSD1309_128X64_NONAME0_1_HW_I2C display(U8G2_R0, U8X8_PIN_NONE, 9, 8);
#else
U8G2_SSD1309_128X64_NONAME0_1_HW_I2C display(U8G2_R0, U8X8_PIN_NONE);
#endif

void draw(bool wrong) {
  display.firstPage();
  do {
    if (wrong) {
      display.drawPixel(64, 32);
    } else {
      display.drawPixel(0, 0);
      display.drawPixel(127, 0);
      display.drawPixel(0, 63);
      display.drawPixel(127, 63);
      display.setFont(u8g2_font_6x10_tf);
      display.drawStr(30, 40, "SSD1309");
    }
  } while (display.nextPage());
}

void setup() {
  Serial.begin(115200);
  display.setI2CAddress(0x3D << 1);
  display.begin();
  draw(true);
  display.setI2CAddress(0x3C << 1);
  display.begin();
  draw(false);
  Serial.println("CM done");
}

void loop() {}
