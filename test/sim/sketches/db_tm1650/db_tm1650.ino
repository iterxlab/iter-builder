// arkhipenko TM1650 1.1.0 against the tm1650 device: init() probes 0x34 (68H) and turns the display on, displayString()
// writes DIG1..DIG4 with the dot bit, setBrightness(3) rewrites the control bytes; the key code is read with the datasheet's
// read-key command 4FH (Wire.requestFrom 0x27). "ready<N>" lets the host press / release keys.
#include <Wire.h>
#include <TM1650.h>

TM1650 tm(4);

int key() { Wire.requestFrom(0x27, 1); return Wire.available() ? Wire.read() : -1; }
void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  tm.init();
  char text[] = { '1', (char)('2' | 0x80), '3', '4', 0 };  // the library sets DP from bit 7 of each character
  tm.displayString(text);
  tm.setBrightness(3);
  Serial.print("k0 "); Serial.println(key());
  ready(1);
  Serial.print("k1 "); Serial.println(key());
  ready(2);
  Serial.print("k2 "); Serial.println(key());
  tm.displayOff();
  ready(3);
  Serial.print("k3 "); Serial.println(key());
  Serial.println("DP done");
}
void loop() {}
