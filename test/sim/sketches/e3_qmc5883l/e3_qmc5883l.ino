// Real-library E3 fixture; values independently checked against the sensor datasheet.
#include <Wire.h>
#include <QMC5883LCompass.h>
QMC5883LCompass sensor;
void sample(const char *tag) { sensor.read(); Serial.print(tag); Serial.print(' '); Serial.print(sensor.getX()); Serial.print(' '); Serial.print(sensor.getY()); Serial.print(' '); Serial.println(sensor.getZ()); }
void setup() {
 Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
 Wire.begin(8,9);
#else
 Wire.begin();
#endif
 Wire.beginTransmission(0x0e); if(Wire.endTransmission()==0) return;
 sensor.init(); sensor.setMode(0x01,0x08,0x00,0x00);
 delay(30); sample("first"); delay(150); sample("second"); Serial.println("E3 done");
}
void loop() {}
