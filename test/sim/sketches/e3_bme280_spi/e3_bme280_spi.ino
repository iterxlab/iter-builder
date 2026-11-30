// Adafruit BME280: calibration and forced measurements on the SDO-low address.
#include <SPI.h>
#include <Adafruit_BME280.h>
Adafruit_BME280 bme(10), absent(9);

bool sample(const char *tag) {
  if (!bme.takeForcedMeasurement()) return false;
  Serial.print(tag); Serial.print(' ');
  Serial.print(bme.readTemperature(), 3); Serial.print(' ');
  Serial.print(bme.readPressure(), 2); Serial.print(' ');
  Serial.println(bme.readHumidity(), 3);
  return true;
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  SPI.begin(4, 5, 6, 10);
#else
  SPI.begin();
#endif
  if (absent.begin() || !bme.begin()) return;
  bme.setSampling(Adafruit_BME280::MODE_FORCED, Adafruit_BME280::SAMPLING_X1,
                  Adafruit_BME280::SAMPLING_X1, Adafruit_BME280::SAMPLING_X1,
                  Adafruit_BME280::FILTER_OFF);
  if (!sample("first")) return;
  delay(120);
  if (!sample("second")) return;
  Serial.println("E3 done");
}

void loop() {}
