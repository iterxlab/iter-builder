// Bosch compensation, forced measurements and heater via Adafruit BME680.
#include <Wire.h>
#include <Adafruit_BME680.h>
Adafruit_BME680 sensor;
void sample(const char *tag) {
  if (!sensor.performReading()) { Serial.println("read failed"); return; }
  Serial.print(tag); Serial.print(' ');
  Serial.print(sensor.temperature, 3); Serial.print(' ');
  Serial.print(sensor.pressure); Serial.print(' ');
  Serial.print(sensor.humidity, 3); Serial.print(' ');
  Serial.println(sensor.gas_resistance);
}
void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  if (sensor.begin(0x77) || !sensor.begin(0x76)) return;
  sensor.setTemperatureOversampling(BME680_OS_1X);
  sensor.setPressureOversampling(BME680_OS_1X);
  sensor.setHumidityOversampling(BME680_OS_1X);
  sensor.setIIRFilterSize(BME680_FILTER_SIZE_0);
  sensor.setGasHeater(320, 150);
  sample("first"); delay(150); sample("second");
  Serial.println("E3 done");
}
void loop() {}
