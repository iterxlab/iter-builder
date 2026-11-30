// model-matrix: GxEPD2 1.6.9 GxEPD2_213_BN (SSD1680) — examples/GxEPD2_HelloWorld core calls: init, firstPage/nextPage, hibernate.
#include "mm_pins.h"
#include <SPI.h>
#include <GxEPD2_BW.h>
#if defined(ARDUINO_ARCH_AVR)
#define MAX_DISPLAY_BUFFER_SIZE 800
#define MAX_HEIGHT(EPD) (EPD::HEIGHT <= MAX_DISPLAY_BUFFER_SIZE / (EPD::WIDTH / 8) ? EPD::HEIGHT : MAX_DISPLAY_BUFFER_SIZE / (EPD::WIDTH / 8))
GxEPD2_BW<GxEPD2_213_BN, MAX_HEIGHT(GxEPD2_213_BN)> display(GxEPD2_213_BN(MM_CS, MM_DC, MM_RST, MM_BUSY));
#else
GxEPD2_BW<GxEPD2_213_BN, GxEPD2_213_BN::HEIGHT> display(GxEPD2_213_BN(MM_CS, MM_DC, MM_RST, MM_BUSY));
#endif
void setup() {
  MM_BEGIN();
  display.init(0);
  display.setRotation(0);
  display.setFullWindow();
  display.firstPage();
  do {
    display.fillScreen(GxEPD_WHITE);
    display.fillRect(0, 0, 8, 8, GxEPD_BLACK);
    display.drawPixel(121, 249, GxEPD_BLACK);
  } while (display.nextPage());
  Serial.println("MM drawn");
  display.hibernate();
  delay(50);
  MM_DONE();
}
void loop() {}
