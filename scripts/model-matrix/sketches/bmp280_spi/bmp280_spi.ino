// model-matrix case bmp280_spi
#define MM_BME 0
#define MM_SPI 1
// model-matrix: Adafruit BMP280 3.0.0 / BME280 2.3.0 — examples bmp280test / bme280test + advancedsettings (forced mode).
#include "mm_pins.h"
#include <Wire.h>
#include <SPI.h>
#if MM_BME
#include <Adafruit_BME280.h>
#if MM_SPI
Adafruit_BME280 sensor(MM_CS);
#else
Adafruit_BME280 sensor;
#endif
#else
#include <Adafruit_BMP280.h>
#if MM_SPI
Adafruit_BMP280 sensor(MM_CS);
#else
Adafruit_BMP280 sensor;
#endif
#endif

bool sample(const char *tag) {
  if (!sensor.takeForcedMeasurement()) return false;
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(sensor.readTemperature(), 3); Serial.print(' ');
#if MM_BME
  Serial.print(sensor.readPressure(), 2); Serial.print(' ');
  Serial.println(sensor.readHumidity(), 3);
#else
  Serial.println(sensor.readPressure(), 2);
#endif
  return true;
}

void setup() {
  MM_BEGIN();
#if MM_SPI
  bool ok = sensor.begin();
#else
  Wire.begin();
  bool ok = sensor.begin(0x76);
#endif
  if (!ok) { MM_FAIL("begin"); return; }
#if MM_BME
  sensor.setSampling(Adafruit_BME280::MODE_FORCED, Adafruit_BME280::SAMPLING_X2, Adafruit_BME280::SAMPLING_X16,
                     Adafruit_BME280::SAMPLING_X4, Adafruit_BME280::FILTER_OFF);
#else
  sensor.setSampling(Adafruit_BMP280::MODE_FORCED, Adafruit_BMP280::SAMPLING_X2, Adafruit_BMP280::SAMPLING_X16,
                     Adafruit_BMP280::FILTER_OFF);
#endif
  if (!sample("first")) { MM_FAIL("forced"); return; }
  delay(150);  // the runner changes the scene when it sees "MM first"
  if (!sample("second")) { MM_FAIL("forced"); return; }
  MM_DONE();
}
void loop() {}
