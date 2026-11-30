// Adafruit BMP5xx Library 1.0.3 (Bosch BMP5 API) against the bmp580 descriptor device (scripts/descriptor-pipeline step 3):
// begin() at 0x46 succeeds (soft reset, CHIP_ID, NVM/POR status, OSR 2x/16x, 50 Hz, IIR coefficient 1, NORMAL, drdy source, INT config)
// and fails at 0x47; readTemperature() / readPressure() in NORMAL mode, then again after "ready1" once the IIR filter has settled.
#include <Wire.h>
#include <Adafruit_BMP5xx.h>

Adafruit_BMP5xx bmp;
Adafruit_BMP5xx absent;

void setup() {
  Serial.begin(115200);
  bool ok = bmp.begin((uint8_t)0x46, &Wire);
  bool bad = absent.begin((uint8_t)0x47, &Wire);
  Serial.print("begin "); Serial.print(ok); Serial.print(' '); Serial.println(bad);
  delay(200);
  Serial.print("t1 "); Serial.println(bmp.readTemperature(), 6);
  Serial.print("p1 "); Serial.println(bmp.readPressure(), 6);
  Serial.println("ready1");
  delay(600);
  Serial.print("t2 "); Serial.println(bmp.readTemperature(), 6);
  Serial.print("p2 "); Serial.println(bmp.readPressure(), 6);
  Serial.println("DP done");
}

void loop() {}
