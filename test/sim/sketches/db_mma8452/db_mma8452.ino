// SparkFun MMA8452Q Accelerometer 1.4.0 against the mma8452 descriptor device (scripts/descriptor-pipeline step 3):
// begin() at 0x1D succeeds and at 0x1C fails (WHO_AM_I, ±2 g, 800 Hz, PL_EN and tap setup, ACTIVE);
// read() of the 12-bit data and the library's g values; new values after "ready1"; setScale(SCALE_8G) after "ready2".
#include <Wire.h>
#include <SparkFun_MMA8452Q.h>

MMA8452Q accel;
MMA8452Q absent;

void show(const char *tag) {
  while (!accel.available()) {}
  accel.read();
  Serial.print(tag); Serial.print(' ');
  Serial.print(accel.x); Serial.print(' '); Serial.print(accel.y); Serial.print(' '); Serial.print(accel.z); Serial.print(' ');
  Serial.print(accel.cx, 5); Serial.print(' '); Serial.print(accel.cy, 5); Serial.print(' '); Serial.println(accel.cz, 5);
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  bool ok = accel.begin(Wire, 0x1D);
  bool no = absent.begin(Wire, 0x1C);
  Serial.print("begin "); Serial.print(ok); Serial.print(' '); Serial.println(no);
  delay(10);
  show("a");
  Serial.println("ready1"); delay(10);
  show("b");
  accel.setScale(SCALE_8G);
  Serial.println("ready2"); delay(10);
  show("c");
  Serial.println("DP done");
}

void loop() {}
