// model-matrix: Adafruit LIS3DH 1.3.0 - examples/acceldemo core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_LIS3DH.h>
Adafruit_LIS3DH lis;
void sample(const char *tag) {
  lis.read();
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(lis.x_g, 4); Serial.print(' '); Serial.print(lis.y_g, 4); Serial.print(' '); Serial.println(lis.z_g, 4);
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!lis.begin(0x18)) { MM_FAIL("begin"); return; }
  lis.setRange(LIS3DH_RANGE_2_G);
  lis.setDataRate(LIS3DH_DATARATE_100_HZ);
  delay(30);
  sample("first");
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second");
  lis.setRange(LIS3DH_RANGE_4_G);
  delay(50);
  sample("third");
  MM_DONE();
}
void loop() {}
