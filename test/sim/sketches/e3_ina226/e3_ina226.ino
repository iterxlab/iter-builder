// INA226: 1.25mV bus LSB, 2.5uV shunt LSB and calibrated signed current.
#include <Wire.h>
#include <INA226.h>
INA226 sensor(0x40), absent(0x41);
void sample(const char *tag) {
  Serial.print(tag); Serial.print(' ');
  Serial.print(sensor.getBusVoltage(), 4); Serial.print(' ');
  Serial.print(sensor.getShuntVoltage(), 6); Serial.print(' ');
  Serial.println(sensor.getCurrent(), 6);
}
void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  if (absent.begin() || !sensor.begin()) return;
  if (sensor.setMaxCurrentShunt(0.8, 0.1) != 0) { Serial.println("calibration failed"); return; }
  delay(30); sample("first"); delay(150); sample("second");
  Serial.println("E3 done");
}
void loop() {}
