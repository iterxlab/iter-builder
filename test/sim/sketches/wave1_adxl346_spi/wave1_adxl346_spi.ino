// Wave 1 Models-A E2E: SparkFun ADXL345 Arduino Library@1.0.0 against adxl346-spi over UNO hardware SPI (SPI_MODE3).
// Verifies DEVID = 0xE6 and ORIENT_CONF = 0x25 over SPI, 10-bit ±4g (128 LSB/g) and full-res ±16g (256 LSB/g) scaling,
// and response to sim stimulus.
#include <SPI.h>
#include <SparkFun_ADXL345.h>

ADXL345 adxl = ADXL345(SS);

static uint8_t readSpiReg(uint8_t reg) {
  SPI.beginTransaction(SPISettings(5000000, MSBFIRST, SPI_MODE3));
  digitalWrite(SS, LOW);
  SPI.transfer((uint8_t)(0x80 | reg));
  uint8_t v = SPI.transfer(0x00);
  digitalWrite(SS, HIGH);
  SPI.endTransaction();
  return v;
}

static void report(const char *tag) {
  int x, y, z;
  adxl.readAccel(&x, &y, &z);
  Serial.print(tag); Serial.print(' ');
  Serial.print(x); Serial.print(' '); Serial.print(y); Serial.print(' '); Serial.println(z);
}

void setup() {
  Serial.begin(115200);
  adxl.powerOn();
  adxl.setSpiBit(0);
  Serial.print("id "); Serial.print(readSpiReg(0x00)); Serial.print(' '); Serial.println(readSpiReg(0x3B));

  adxl.setRangeSetting(4);
  adxl.setFullResBit(false);
  adxl.setRate(100);
  delay(30);
  report("v1");

  adxl.setRangeSetting(16);
  adxl.setFullResBit(true);
  Serial.println("ready1");
  delay(30);
  report("v2");
  Serial.println("WAVE1 done");
}

void loop() {}
