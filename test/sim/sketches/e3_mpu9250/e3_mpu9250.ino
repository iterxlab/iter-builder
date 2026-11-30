// Real library IMU subset; MPU9250's separate AK8963 is explicitly outside this model.
#include <Wire.h>
#include <MPU9250_WE.h>
MPU9250_WE sensor(0x68), absent(0x69);
void sample(const char *tag) { xyzFloat a=sensor.getGValues(); xyzFloat g=sensor.getGyrValues();
 Serial.print(tag); Serial.print(' '); Serial.print(a.x,5); Serial.print(' '); Serial.print(a.y,5); Serial.print(' '); Serial.print(a.z,5); Serial.print(' '); Serial.print(g.x,4); Serial.print(' '); Serial.println(sensor.getTemperature(),3); }
void setup() {
 Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
 Wire.begin(8,9);
#else
 Wire.begin();
#endif
 if(absent.init() || !sensor.init()) return;
 sensor.setAccRange(MPU9250_ACC_RANGE_2G); sensor.setGyrRange(MPU9250_GYRO_RANGE_250);
 delay(30); sample("first"); delay(150); sample("second"); Serial.println("E3 done");
}
void loop() {}
