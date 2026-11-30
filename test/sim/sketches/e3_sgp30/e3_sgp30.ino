// Real-library E3 fixture; values independently checked against the sensor datasheet.
#include <Wire.h>
#include <Adafruit_SGP30.h>
Adafruit_SGP30 sensor;
void sample(const char *tag) { if(!sensor.IAQmeasure() || !sensor.IAQmeasureRaw()) return; Serial.print(tag); Serial.print(' '); Serial.print(sensor.eCO2); Serial.print(' '); Serial.print(sensor.TVOC); Serial.print(' '); Serial.print(sensor.rawH2); Serial.print(' '); Serial.println(sensor.rawEthanol); }
void setup() {
 Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
 Wire.begin(8,9);
#else
 Wire.begin();
#endif
 Wire.beginTransmission(0x59); if(Wire.endTransmission()==0) { Serial.println("absent address ACK"); return; }
 if(!sensor.begin()) { Serial.println("SGP begin failed"); return; }
 // Datasheet 6.1: the first 15 s after IAQ init return fixed 400 ppm / 0 ppb.
 if(!sensor.IAQmeasure()) { Serial.println("SGP initial read failed"); return; }
 if(sensor.eCO2!=400 || sensor.TVOC!=0) { Serial.print("SGP warmup values "); Serial.print(sensor.eCO2); Serial.print(' '); Serial.println(sensor.TVOC); return; }
 for(int n=0;n<16;n++){ delay(1000); if(!sensor.IAQmeasure()) { Serial.println("SGP periodic read failed"); return; } }
 sample("first"); delay(1000); sample("second"); Serial.println("E3 done");
}
void loop() {}
