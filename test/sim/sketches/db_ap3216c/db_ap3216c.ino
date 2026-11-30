// AP3216_WE 1.2.2 against the ap3216c device: init() resets and selects ALS + PS + IR (it does not wait the 10 ms reset),
// then ALS lux, raw PS and IR counts, OBJ (objectIsNear) and the 5162 lux range. "ready<N>" lets the host change the scene.
#include <Wire.h>
#include <AP3216_WE.h>

AP3216_WE sensor;

void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) {
  Serial.print(tag); Serial.print(' '); Serial.print(sensor.getAmbientLight(), 4); Serial.print(' ');
  Serial.print(sensor.getProximity()); Serial.print(' '); Serial.print(sensor.getIRData()); Serial.print(' '); Serial.println(sensor.objectIsNear());
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  sensor.init();
  Wire.beginTransmission(0x1F); Serial.print("absent "); Serial.println(Wire.endTransmission() == 0);
  delay(200);
  show("m1");
  ready(1);
  sensor.setLuxRange(RANGE_5162);
  delay(260);
  show("m2");
  Serial.println("DP done");
}
void loop() {}
