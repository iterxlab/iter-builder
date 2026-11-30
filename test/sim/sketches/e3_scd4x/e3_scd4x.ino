// Real-library E3 fixture; values independently checked against the sensor datasheet.
#include <Wire.h>
#include <SensirionI2cScd4x.h>
SensirionI2cScd4x sensor;
void sample(const char *tag) { uint16_t co2; float temperature,humidity; bool ready=false; int16_t err=sensor.getDataReadyStatus(ready); if(err || !ready) { Serial.print("ready error "); Serial.print(err); Serial.print(" ready "); Serial.println(ready); return; } err=sensor.readMeasurement(co2,temperature,humidity); if(err) { Serial.print("read error "); Serial.println(err); return; } Serial.print(tag); Serial.print(' '); Serial.print(co2); Serial.print(' '); Serial.print(temperature,3); Serial.print(' '); Serial.println(humidity,3); }
void setup() {
 Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
 Wire.begin(8,9);
#else
 Wire.begin();
#endif
 Wire.beginTransmission(0x63); if(Wire.endTransmission()==0) return;
 sensor.begin(Wire,0x62);
 if(sensor.stopPeriodicMeasurement()!=0 || sensor.setTemperatureOffset(0)!=0 || sensor.startPeriodicMeasurement()!=0) return;
 delay(5100); sample("first"); delay(5100); sample("second");
 if(sensor.stopPeriodicMeasurement()!=0) return;
 Serial.println("E3 done");
}
void loop() {}
