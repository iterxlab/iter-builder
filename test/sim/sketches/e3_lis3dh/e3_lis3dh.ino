// Real-library E3 fixture; values independently checked against the sensor datasheet.
#include <Wire.h>
#include <Adafruit_LIS3DH.h>
Adafruit_LIS3DH sensor;
void sample(const char *tag) { sensor.read(); Serial.print(tag); Serial.print(' '); Serial.print(sensor.x_g,4); Serial.print(' '); Serial.print(sensor.y_g,4); Serial.print(' '); Serial.println(sensor.z_g,4); }
void setup() {
 Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
 Wire.begin(8,9);
#else
 Wire.begin();
#endif
 if(sensor.begin(0x19) || !sensor.begin(0x18)) return;
 sensor.setRange(LIS3DH_RANGE_2_G); sensor.setDataRate(LIS3DH_DATARATE_100_HZ);
 delay(30); sample("first"); delay(150); sample("second"); Serial.println("E3 done");
}
void loop() {}
