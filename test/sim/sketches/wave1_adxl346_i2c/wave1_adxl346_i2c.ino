// Wave 1 Models-A E2E: SparkFun ADXL345 Arduino Library@1.0.0 against adxl346 over UNO hardware I2C.
// Verifies DEVID = 0xE6, ORIENT_CONF reset = 0x25, absent address 0x1D NACK, POWER_CTL Measure, DATA_FORMAT full-res ±16g,
// INT_SOURCE DATA_READY/Overrun clear on read, stimulus change, and OFSX/Y/Z offset registers.
#include <Wire.h>
#include <SparkFun_ADXL345.h>

ADXL345 adxl = ADXL345();

static int readI2cReg(uint8_t addr, uint8_t reg) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  if (Wire.endTransmission() != 0) return -1;
  if (Wire.requestFrom(addr, (uint8_t)1) != 1) return -1;
  return Wire.read();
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
  int id = readI2cReg(0x53, 0x00);
  int orientConf = readI2cReg(0x53, 0x3B);
  int bad = readI2cReg(0x1D, 0x00);
  Serial.print("id "); Serial.print(id); Serial.print(' '); Serial.print(orientConf); Serial.print(' '); Serial.println(bad);

  adxl.setRangeSetting(16);
  adxl.setFullResBit(true);
  adxl.setRate(100);
  delay(30);
  Serial.print("source "); Serial.println(adxl.getInterruptSource(), HEX);
  report("v1");
  Serial.print("after "); Serial.println(adxl.getInterruptSource(), HEX);
  Serial.println("ready1");
  delay(35);
  report("v2");
  adxl.setAxisOffset(10, 0, -5);
  delay(30);
  report("v3");
  Serial.println("WAVE1 done");
}

void loop() {}
