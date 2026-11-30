// Bosch compensation, forced measurements and heater via Adafruit BME680.
#include <SPI.h>
#include <Adafruit_BME680.h>
Adafruit_BME680 sensor(10), absent(9);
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
  SPI.begin(4, 5, 6, 10);
#else
  SPI.begin();
#endif
  if (absent.begin() || !sensor.begin()) return;
  sensor.setTemperatureOversampling(BME680_OS_1X);
  sensor.setPressureOversampling(BME680_OS_1X);
  sensor.setHumidityOversampling(BME680_OS_1X);
  sensor.setIIRFilterSize(BME680_FILTER_SIZE_0);
  sensor.setGasHeater(320, 150);
  sample("first"); delay(150); sample("second");
  Serial.println("E3 done");
}
void loop() {}
