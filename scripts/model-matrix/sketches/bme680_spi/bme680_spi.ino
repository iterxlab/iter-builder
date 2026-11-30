// model-matrix case bme680_spi: Adafruit BME680 2.0.6 — examples/bme680test core calls (forced reading with gas heater).
#define MM_SPI 1
#include "mm_pins.h"
#include <Wire.h>
#include <SPI.h>
#include <Adafruit_BME680.h>
#if MM_SPI
Adafruit_BME680 sensor(MM_CS);
#else
Adafruit_BME680 sensor;
#endif
bool sample(const char *tag) {
  if (!sensor.performReading()) return false;
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(sensor.temperature, 3); Serial.print(' ');
  Serial.print(sensor.pressure); Serial.print(' ');
  Serial.print(sensor.humidity, 3); Serial.print(' ');
  Serial.println(sensor.gas_resistance);
  return true;
}
void setup() {
  MM_BEGIN();
#if MM_SPI
  bool ok = sensor.begin();
#else
  Wire.begin();
  bool ok = sensor.begin(0x77);
#endif
  if (!ok) { MM_FAIL("begin"); return; }
  sensor.setTemperatureOversampling(BME680_OS_8X);
  sensor.setHumidityOversampling(BME680_OS_2X);
  sensor.setPressureOversampling(BME680_OS_4X);
  sensor.setIIRFilterSize(BME680_FILTER_SIZE_0);
  sensor.setGasHeater(320, 150);  // 320 °C for 150 ms
  if (!sample("first")) { MM_FAIL("performReading"); return; }
  delay(150);  // the runner changes the scene when it sees "MM first"
  if (!sample("second")) { MM_FAIL("performReading"); return; }
  MM_DONE();
}
void loop() {}
