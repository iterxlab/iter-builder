// B2 mt6701: MT6701-arduino 1.2.1 (I_AM_ENGINEER), one encoder on I2C (Wire, 0x06, single-byte reads of 0x03 then 0x04)
// and one on SSI (hardware SPI, SPI_MODE1, CSN on D10). The host sets new angles / field status after each "ready" line.
#include <SPI.h>
#include <Wire.h>
#include <MT6701.h>

MT6701 i2c;
MT6701 ssi;

static void phase(char tag) {
  Serial.print(tag);
  Serial.print(" i2c=");
  Serial.print(i2c.angleRead(), 3);
  Serial.print(" ssi=");
  Serial.print(ssi.angleRead(), 3);
  Serial.print(" st=");
  Serial.println((int)ssi.fieldStatusRead());
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  SPI.begin();
  bool ok = i2c.initializeI2C() && ssi.initializeSSI(10);
  Serial.println(ok ? "init ok" : "init fail");
  phase('a');
  Serial.println("ready1");
  delay(20);
  phase('b');
  Serial.println("mt6701 done");
}

void loop() {}
