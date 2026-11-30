// MS5611 0.5.2 (Rob Tillaart) against the ms5803-01ba descriptor device (first-order math shared with MS5611; 20..45 °C, where both second orders are zero) (scripts/descriptor-pipeline step 3):
// begin() at 0x77 succeeds (reset + PROM C1..C6 non-zero) and at 0x76 fails; read() at OSR 256 (default) and OSR 4096;
// each "ready<N>" lets the host set temperature and pressure, then the sketch reads again.
#include <Wire.h>
#include "MS5611.h"

MS5611 sensor(0x77);
MS5611 absent(0x76);

void show(const char *tag) {
  int r = sensor.read();
  Serial.print(tag); Serial.print(' '); Serial.print(r); Serial.print(' ');
  Serial.print(sensor.getTemperature(), 2); Serial.print(' '); Serial.println(sensor.getPressure(), 2);
}
void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }

void setup() {
  Serial.begin(115200);
  Wire.begin();
  Serial.print("begin "); Serial.print(sensor.begin()); Serial.print(' '); Serial.println(absent.begin());
  Serial.print("prom "); for (uint8_t k = 1; k <= 6; k++) { Serial.print(sensor.getProm(k)); Serial.print(' '); } Serial.println();
  show("a");
  ready(1);
  sensor.setOversampling(OSR_ULTRA_HIGH);
  show("b");
  ready(2);
  show("c");
  Serial.println("DP done");
}

void loop() {}
