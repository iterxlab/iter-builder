// model-matrix: QMC5883LCompass 1.2.3 - examples/xyz core calls (init, setMode, read, getX/Y/Z).
#include "mm_pins.h"
#include <Wire.h>
#include <QMC5883LCompass.h>
QMC5883LCompass compass;
void sample(const char *tag) {
  compass.read();
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(compass.getX()); Serial.print(' '); Serial.print(compass.getY()); Serial.print(' '); Serial.println(compass.getZ());
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  compass.init();
  compass.setMode(0x01, 0x08, 0x00, 0x00);  // continuous, 100 Hz, 2 G, OSR 512
  delay(30);
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  compass.setMode(0x01, 0x0C, 0x10, 0x00);  // continuous, 200 Hz, 8 G
  delay(30);
  sample("third");
  MM_DONE();
}
void loop() {}
