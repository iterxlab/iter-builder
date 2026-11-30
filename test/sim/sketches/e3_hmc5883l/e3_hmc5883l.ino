// Real-library E3 fixture; values independently checked against the sensor datasheet.
#include <Wire.h>
#include <Adafruit_HMC5883_U.h>
Adafruit_HMC5883_Unified sensor(1);
bool ready() { for (int n=0;n<100;n++) { Wire.beginTransmission(0x1e); Wire.write(0x09); if(Wire.endTransmission()!=0) return false; if(Wire.requestFrom(0x1e,1)==1 && (Wire.read()&1)) return true; delay(5); } return false; }
void sample(const char *tag) { if(!ready()) return; sensors_event_t event; if(!sensor.getEvent(&event)) return; Serial.print(tag); Serial.print(' '); Serial.print(event.magnetic.x,3); Serial.print(' '); Serial.print(event.magnetic.y,3); Serial.print(' '); Serial.println(event.magnetic.z,3); }
void setup() {
 Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
 Wire.begin(8,9);
#else
 Wire.begin();
#endif
 Wire.beginTransmission(0x1f); if(Wire.endTransmission()==0) return;
 if(!sensor.begin()) return;
 sensor.setMagGain(HMC5883_MAGGAIN_1_3);
 delay(100); sample("first"); delay(150); sample("second"); Serial.println("E3 done");
}
void loop() {}
