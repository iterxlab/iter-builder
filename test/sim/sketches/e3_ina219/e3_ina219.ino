// Adafruit INA219: calibration, positive and negative shunt values.
#include <Wire.h>
#include <Adafruit_INA219.h>
Adafruit_INA219 ina(0x40);
Adafruit_INA219 wrong(0x41);

void sample(const char *tag) {
  Serial.print(tag); Serial.print(' ');
  Serial.print(ina.getBusVoltage_V(), 3); Serial.print(' ');
  Serial.print(ina.getShuntVoltage_mV(), 3); Serial.print(' ');
  Serial.print(ina.getCurrent_mA(), 3); Serial.print(' ');
  Serial.println(ina.getPower_mW(), 3);
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  if (wrong.begin(&Wire) || !ina.begin(&Wire)) return;
  delay(50);
  sample("first");
  delay(120);
  sample("second");
  Serial.println("E3 done");
}

void loop() {}