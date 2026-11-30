// U8g2 2.36.19 SSD1306 72x40 ER driver (the driver 0.42" SSD1315 modules use): panel corners at RAM columns 28..99.
#include <U8g2lib.h>
#ifdef ARDUINO_ARCH_ESP32
U8G2_SSD1306_72X40_ER_1_HW_I2C display(U8G2_R0, U8X8_PIN_NONE, 9, 8);
#else
U8G2_SSD1306_72X40_ER_1_HW_I2C display(U8G2_R0, U8X8_PIN_NONE);
#endif

void setup() {
  Serial.begin(115200);
  display.begin();
  display.firstPage();
  do {
    display.drawPixel(0, 0);
    display.drawPixel(71, 0);
    display.drawPixel(0, 39);
    display.drawPixel(71, 39);
  } while (display.nextPage());
  Serial.println("CM done");
}

void loop() {}
