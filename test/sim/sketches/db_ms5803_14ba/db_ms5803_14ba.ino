// SparkFun MS5803-14BA Pressure Sensor 1.1.4 against the ms5803-14ba descriptor device (scripts/descriptor-pipeline step 3):
// begin() (reset + PROM W0..W7), getTemperature() at ADC_512 and getPressure() at ADC_4096; "ready<N>" lets the host inject new values.
#include <Wire.h>
#include <SparkFun_MS5803_I2C.h>

MS5803 sensor(ADDRESS_HIGH);

void show(const char *tag) {
  float t = sensor.getTemperature(CELSIUS, ADC_512);
  float p = sensor.getPressure(ADC_4096);
  Serial.print(tag); Serial.print(' '); Serial.print(t, 2); Serial.print(' '); Serial.println(p, 1);
}
void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }

void setup() {
  Serial.begin(115200);
  Wire.begin();
  sensor.reset();
  Serial.print("begin "); Serial.println(sensor.begin());
  show("a");
  ready(1);
  show("b");
  ready(2);
  show("c");
  Serial.println("DP done");
}

void loop() {}
