// BMP280 datasheet compensation through the pinned Adafruit library.
#include <SPI.h>
#include <Adafruit_BMP280.h>
Adafruit_BMP280 sensor(10), absent(9);
void sample(const char *tag) {
  if (!sensor.takeForcedMeasurement()) return;
  Serial.print(tag); Serial.print(' ');
  Serial.print(sensor.readTemperature(), 3); Serial.print(' ');
  Serial.println(sensor.readPressure(), 2);
}
void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  SPI.begin(4, 5, 6, 10);
#else
  SPI.begin();
#endif
  if (absent.begin() || !sensor.begin()) return;
  sensor.setSampling(Adafruit_BMP280::MODE_FORCED, Adafruit_BMP280::SAMPLING_X1,
    Adafruit_BMP280::SAMPLING_X1, Adafruit_BMP280::FILTER_OFF);
  sample("first"); delay(150); sample("second");
  Serial.println("E3 done");
}
void loop() {}
