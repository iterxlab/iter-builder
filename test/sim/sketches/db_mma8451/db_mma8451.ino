// Adafruit MMA8451 Library 1.2.3 against the mma8451 descriptor device (scripts/descriptor-pipeline step 3):
// begin() at 0x1D succeeds and at 0x1C fails (WHO_AM_I, RST and its poll, ±4 g, DRDY interrupt on INT1, PL_EN, ACTIVE + LNOISE at 800 Hz);
// read() of the 14-bit data; new values after "ready1"; setRange(8 G) and a value beyond the LNOISE ±4 g limit after "ready2".
#include <Wire.h>
#include <Adafruit_MMA8451.h>

Adafruit_MMA8451 mma;
Adafruit_MMA8451 absent;

void show(const char *tag) {
  mma.read();
  Serial.print(tag); Serial.print(' ');
  Serial.print(mma.x); Serial.print(' '); Serial.print(mma.y); Serial.print(' '); Serial.print(mma.z); Serial.print(' ');
  Serial.print(mma.x_g, 5); Serial.print(' '); Serial.print(mma.y_g, 5); Serial.print(' '); Serial.println(mma.z_g, 5);
}

void setup() {
  Serial.begin(115200);
  bool ok = mma.begin(0x1D);
  bool no = absent.begin(0x1C);
  Serial.print("begin "); Serial.print(ok); Serial.print(' '); Serial.println(no);
  Serial.print("range "); Serial.println(mma.getRange());
  delay(10);
  show("a");
  Serial.println("ready1"); delay(10);
  show("b");
  mma.setRange(MMA8451_RANGE_8_G);
  Serial.println("ready2"); delay(10);
  Serial.print("range "); Serial.println(mma.getRange());
  show("c");
  Serial.println("DP done");
}

void loop() {}
