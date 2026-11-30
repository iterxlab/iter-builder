// Pololu L3G 3.0.0 against the l3g4200d descriptor device (scripts/descriptor-pipeline step 3):
// init() auto-detects the L3G4200D at 0x69 by WHO_AM_I (D3h); a D20 probe (0x6A/0x6B) fails; enableDefault() (250 dps, 200 Hz);
// read() uses the SUB MSB auto-increment over OUT_X_L..OUT_Z_H; after "ready1" the host sets new rates and the sketch selects 2000 dps.
#include <Wire.h>
#include <L3G.h>

L3G gyro;
L3G absent;

void dump(const char *tag) {
  gyro.read();
  Serial.print(tag); Serial.print(' ');
  Serial.print(gyro.g.x); Serial.print(' '); Serial.print(gyro.g.y); Serial.print(' '); Serial.println(gyro.g.z);
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  bool ok = gyro.init();
  bool bad = absent.init(L3G::device_D20, L3G::sa0_auto);
  Serial.print("begin "); Serial.print(ok); Serial.print(' '); Serial.print(bad); Serial.print(' '); Serial.println(gyro.getDeviceType() == L3G::device_4200D);
  gyro.enableDefault();
  delay(20);
  dump("v1");
  gyro.writeReg(L3G::CTRL_REG4, 0x20);
  Serial.println("ready1");
  delay(20);
  dump("v2");
  Serial.println("DP done");
}

void loop() {}
