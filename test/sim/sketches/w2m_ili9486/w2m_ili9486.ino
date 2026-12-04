/**
 * [INPUT]: ILI9486_SPI 1.0.5 on UNO hardware SPI. ILITEK ILI9486 “a-Si TFT LCD
 *          Single Chip Driver, 320RGBx480 Resolution and 262K-color” V0.01 §§7.7.2, 8.2.
 * [OUTPUT]: Three primary-color blocks, a white F and the serial completion marker.
 * [POS]: Firmware fixture for test/sim/w2m-ili9486.test.mjs.
 * [PROTOCOL]: Update this header when changing the fixture, then check AGENTS.md.
 */
#include <ILI9486_SPI.h>

ILI9486_SPI tft(10, 9, 8);

void setup() {
  Serial.begin(115200);
  tft.setSpiKludge(false);
  tft.init();
  tft.setRotation(0);
  tft.fillRect(10, 10, 20, 20, 0xF800);
  tft.fillRect(40, 10, 20, 20, 0x07E0);
  tft.fillRect(10, 50, 20, 20, 0x001F);
  tft.drawChar(80, 20, 'F', 0xFFFF, 0x0000, 1);
  Serial.println(F("W2M done"));
}

void loop() {}
