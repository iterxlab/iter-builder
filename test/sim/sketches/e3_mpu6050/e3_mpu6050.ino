// Adafruit MPU6050: AD0 address detection, scaled reads and ±2 g saturation.
#include <Wire.h>
#include <Adafruit_MPU6050.h>
Adafruit_MPU6050 mpu;

void sample(const char *tag) {
  sensors_event_t a, g, t;
  mpu.getEvent(&a, &g, &t);
  Serial.print(tag); Serial.print(' ');
  Serial.print(a.acceleration.x, 5); Serial.print(' ');
  Serial.print(a.acceleration.y, 5); Serial.print(' ');
  Serial.print(g.gyro.x, 5); Serial.print(' ');
  Serial.println(t.temperature, 4);
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  if (mpu.begin(0x68) || !mpu.begin(0x69)) return;
  mpu.setAccelerometerRange(MPU6050_RANGE_2_G);
  mpu.setGyroRange(MPU6050_RANGE_250_DEG);
  delay(50);
  sample("first");
  delay(120);
  sample("second");
  Serial.println("E3 done");
}

void loop() {}