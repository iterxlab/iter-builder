// Adafruit BME280: calibration and forced measurements on the SDO-low address.
#include <Wire.h>
#include <Adafruit_BME280.h>
Adafruit_BME280 bme;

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
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  if (bme.begin(0x77) || !bme.begin(0x76)) return;
  bme.setSampling(Adafruit_BME280::MODE_FORCED, Adafruit_BME280::SAMPLING_X1,
                  Adafruit_BME280::SAMPLING_X1, Adafruit_BME280::SAMPLING_X1,
                  Adafruit_BME280::FILTER_OFF);
  if (!sample("first")) return;
  delay(120);
  if (!sample("second")) return;
  Serial.println("E3 done");
}

void loop() {}