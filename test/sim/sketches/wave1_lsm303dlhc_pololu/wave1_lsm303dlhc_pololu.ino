// Wave 1 Models-A E2E: Pololu LSM303@3.0.1 auto-detecting LSM303DLHC (accel 0x19 + mag 0x1E) on UNO I2C.
// Verifies init(device_auto) detects device_DLHC, enableDefault(), and simultaneous accel + mag stimulus response.
#include <Wire.h>
#include <LSM303.h>

LSM303 compass;

static void dump(const char *tag) {
  compass.read();
  Serial.print(tag); Serial.print(' ');
  Serial.print(compass.a.x >> 4); Serial.print(' ');
  Serial.print(compass.a.y >> 4); Serial.print(' ');
  Serial.print(compass.a.z >> 4); Serial.print(' ');
  Serial.print(compass.m.x); Serial.print(' ');
  Serial.print(compass.m.y); Serial.print(' ');
  Serial.println(compass.m.z);
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  bool ok = compass.init();
  Serial.print("begin "); Serial.print(ok ? 1 : 0); Serial.print(' ');
  Serial.println(compass.getDeviceType() == LSM303::device_DLHC ? 1 : 0);
  compass.enableDefault();
  delay(150);
  dump("v1");
  Serial.println("ready1");
  delay(150);
  dump("v2");
  Serial.println("WAVE1 done");
}

void loop() {}
