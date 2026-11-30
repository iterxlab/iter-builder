// U8g2 2.36.19 SH1106 NONAME page buffer, with explicit addresses.
#include <U8g2lib.h>
#ifdef ARDUINO_ARCH_ESP32
U8G2_SH1106_128X64_NONAME_1_HW_I2C display(U8G2_R0, U8X8_PIN_NONE, 9, 8);
#else
U8G2_SH1106_128X64_NONAME_1_HW_I2C display(U8G2_R0, U8X8_PIN_NONE);
#endif

void draw(bool wrong) {
  display.firstPage();
  do {
    if (wrong) {
      display.drawPixel(64, 32);
    } else {
      display.drawPixel(0, 0);
      display.drawPixel(127, 0);
      display.drawPixel(1, 7);
      display.drawPixel(126, 8);
      display.drawPixel(0, 63);
      display.drawPixel(127, 63);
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
  Serial.println("E3 done");
}

void loop() {}