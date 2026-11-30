// Adafruit BMP3XX 2.1.6 (Bosch BMP3 API, double-precision compensation): wrong address, oversampling settings, forced readings, then power loss.
// performReading() starts a forced conversion and reads the data registers right away, so each call returns the previous conversion.
#include <Wire.h>
#include <Adafruit_BMP3XX.h>
Adafruit_BMP3XX bmp;

void reading(const char *tag) {
  bool ok = bmp.performReading();
  Serial.print(tag); Serial.print(' '); Serial.print(ok);
  Serial.print(' '); Serial.print(bmp.temperature, 4); Serial.print(' '); Serial.println(bmp.pressure, 2);
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#endif
  Serial.println(bmp.begin_I2C(0x77) ? "wrong ack" : "wrong nack");
  Serial.println(bmp.begin_I2C(0x76) ? "begin ok" : "begin failed");
  bmp.setTemperatureOversampling(BMP3_OVERSAMPLING_2X);
  bmp.setPressureOversampling(BMP3_OVERSAMPLING_8X);
  bmp.setIIRFilterCoeff(BMP3_IIR_FILTER_DISABLE);
  reading("stale");
  delay(50);
  reading("first");
  delay(50);  // the conversion this call started finishes before the new conditions are injected
  Serial.println("first done");
  delay(50);
  reading("lag");
  delay(50);
  reading("second");
  Serial.println("second done");
  delay(50);
  reading("off");
  Serial.println("CM done");
}

void loop() {}
