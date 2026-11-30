// Adafruit QMC5883P 1.0.2 against the qmc5883p descriptor device (scripts/descriptor-pipeline step 3): begin() checks CHIPID 0x80 at 0x2C,
// a second instance at 0x2D fails; normal mode 200 Hz, ±8 G (3750 LSB/G); waits for DRDY and reads Gauss; then ±2 G; soft reset restores defaults.
// "ready<N>" lets the host change the field.
#include <Wire.h>
#include <Adafruit_QMC5883P.h>

Adafruit_QMC5883P mag;
Adafruit_QMC5883P absent;

void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) {
  uint32_t t0 = millis();
  while (!mag.isDataReady() && millis() - t0 < 500) {}
  int16_t rx, ry, rz; mag.getRawMagnetic(&rx, &ry, &rz);
  float x, y, z; mag.getGaussField(&x, &y, &z);
  Serial.print(tag); Serial.print(' '); Serial.print(rx); Serial.print(' '); Serial.print(ry); Serial.print(' '); Serial.print(rz); Serial.print(' ');
  Serial.print(x, 4); Serial.print(' '); Serial.print(y, 4); Serial.print(' '); Serial.println(z, 4);
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  Serial.print("begin "); Serial.print(mag.begin()); Serial.print(' '); Serial.println(absent.begin(0x2D));
  mag.setRange(QMC5883P_RANGE_8G);
  mag.setODR(QMC5883P_ODR_200HZ);
  mag.setMode(QMC5883P_MODE_NORMAL);
  delay(10);
  show("m1");
  ready(1);
  delay(10);
  mag.setMode(QMC5883P_MODE_SUSPEND);
  mag.setRange(QMC5883P_RANGE_2G);
  mag.setMode(QMC5883P_MODE_CONTINUOUS);
  delay(5);
  show("m2");
  Serial.print("reset "); Serial.print(mag.softReset()); Serial.print(' '); Serial.println(mag.getMode());
  Serial.println("DP done");
}
void loop() {}
