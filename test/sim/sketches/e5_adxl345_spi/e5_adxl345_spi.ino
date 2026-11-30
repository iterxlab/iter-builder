// E5 adxl345-spi: SparkFun ADXL345 Arduino Library 1.0.0 over hardware SPI (SPI_MODE3, set by the library constructor).
// powerOn() (POWER_CTL 0, 16, 8), 4-wire SPI, +/-16 g full resolution and 100 Hz through the library's read-modify-write
// setters (single-byte reads without MB), then readAccel() (one 6-byte read with MB). The host changes the acceleration
// on "ready"; the sketch then writes the offset registers one byte at a time and reads them back.
#include <SPI.h>
#include <SparkFun_ADXL345.h>

ADXL345 adxl = ADXL345(SS);

static void report(const char *tag) {
  int x, y, z;
  adxl.readAccel(&x, &y, &z);
  Serial.print(tag);
  Serial.print(' ');
  Serial.print(x);
  Serial.print(' ');
  Serial.print(y);
  Serial.print(' ');
  Serial.println(z);
}

void setup() {
  Serial.begin(115200);
  adxl.powerOn();
  adxl.setSpiBit(0);
  adxl.setRangeSetting(16);
  adxl.setFullResBit(true);
  adxl.setRate(100);
  byte range;
  adxl.getRangeSetting(&range);
  Serial.print("range ");
  Serial.print(range);
  Serial.print(" full ");
  Serial.print(adxl.getFullResBit());
  Serial.print(" rate ");
  Serial.println(adxl.getRate());
  delay(30);
  Serial.print("source ");
  Serial.println(adxl.getInterruptSource(), HEX);
  report("a");
  Serial.print("after ");
  Serial.println(adxl.getInterruptSource(), HEX);
  Serial.println("ready");
  delay(50);
  report("b");
  adxl.setAxisOffset(10, 0, -5);
  int ox, oy, oz;
  adxl.getAxisOffset(&ox, &oy, &oz);
  Serial.print("offset ");
  Serial.print(ox);
  Serial.print(' ');
  Serial.print(oy);
  Serial.print(' ');
  Serial.println(oz);
  delay(30);
  report("c");
  Serial.println("ADXL done");
}

void loop() {}
