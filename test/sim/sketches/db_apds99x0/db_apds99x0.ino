// Rob Tillaart APDS9900 0.2.1 against the apds9900 / apds9930 devices (command byte 0xA0 | reg, auto-increment):
// begin() enables PON | AEN | PEN | WEN; 27 ms ALS integration (ATIME 0xF6, 10 cycles), 16x ALS gain, 8 proximity pulses;
// reads CH0, CH1, proximity and the device ID. "ready<N>" lets the host change the scene.
#include <Wire.h>
#include "APDS9900.h"

APDS9900 sensor(&Wire);

void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) {
  Serial.print(tag); Serial.print(' '); Serial.print(sensor.getALS_CDATA()); Serial.print(' ');
  Serial.print(sensor.getALS_IRDATA()); Serial.print(' '); Serial.println(sensor.getPROX_DATA());
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  Serial.print("begin "); Serial.println(sensor.begin());
  sensor.setIntegrationTime(27); sensor.setALSGain(2); sensor.setProximityPulseCount(8); sensor.setProximityDiodeSelect(2);  // PDIODE = 10: Ch1 diode, the only defined value
  Serial.print("id "); Serial.println(sensor.getDeviceID());
  delay(120);
  show("m1");
  ready(1);
  delay(120);
  show("m2");
  Serial.println("DP done");
}
void loop() {}
