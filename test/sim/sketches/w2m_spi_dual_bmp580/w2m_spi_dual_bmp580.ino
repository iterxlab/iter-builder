// [INPUT] Adafruit BMP5xx Library 1.0.3 on UNO SPI, CS D10.
// [OUTPUT] Pressure in hPa and temperature in degrees Celsius across a live change.
// [POS] BMP580 firmware fixture for w2m-spi-dual.test.mjs.
// [PROTOCOL] Bosch Sensortec BMP580 Datasheet, BST-BMP580-DS004-02 rev 1.2, §§4.5, 5.5.
#include <SPI.h>
#include <Adafruit_BMP5xx.h>

Adafruit_BMP5xx bmp;

void sample(const char *tag) {
  Serial.print(tag);
  Serial.print(' ');
  Serial.print(bmp.readPressure(), 5);
  Serial.print(' ');
  Serial.println(bmp.readTemperature(), 5);
}

void setup() {
  Serial.begin(115200);
  Serial.print("begin ");
  bool ok = bmp.begin(10, &SPI);
  Serial.println(ok);
  if (!ok) return;
  delay(200);
  sample("first");
  Serial.println("update");
  delay(800); // Allow the library's default IIR filter to settle.
  sample("second");
  Serial.println("done");
}

void loop() {}
