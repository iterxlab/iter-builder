// Unmodified Arduino_GFX HWSPI uses direct CS/DC GPIO registers on ESP32.
// This is a negative link-audit fixture, distinct from the public HAL adapter.
#include <Arduino_GFX_Library.h>
Arduino_HWSPI bus(7,10,4,6,-1);
Arduino_ILI9488_18bit display(&bus,3,0,false);
void setup() { Serial.begin(115200); display.begin(); display.drawPixel(0,0,0xf800); }
void loop() {}
