// ClosedCube OPT3001 1.1.2 driving an opt3002 descriptor device (identical register map, no device ID register; scripts/descriptor-pipeline step 3).
// The library's lux field applies the OPT3001 0.01 lx LSB, so the sketch prints the raw exponent and mantissa; OPT3002 power = 1.2 nW/cm2 x 2^E x R.
#include <Wire.h>
#include <ClosedCube_OPT3001.h>

ClosedCube_OPT3001 opt;

void show(const char *tag) {
  OPT3001 r = opt.readResult();
  Serial.print(tag); Serial.print(' '); Serial.print(r.raw.Exponent); Serial.print(' '); Serial.print(r.raw.Result); Serial.print(' '); Serial.println(r.error);
}

void setup() {
  Serial.begin(115200);
  opt.begin(0x44);
  Serial.print("id "); Serial.println(opt.readManufacturerID());
  OPT3001_Config c;
  c.rawData = 0;
  c.RangeNumber = 0x0C;
  c.ConvertionTime = 1;
  c.Latch = 1;
  c.ModeOfConversionOperation = 0x03;
  opt.writeConfig(c);
  delay(900);
  show("p1");
  Serial.println("ready1");
  delay(900);
  show("p2");
  Serial.println("DP done");
}

void loop() {}
