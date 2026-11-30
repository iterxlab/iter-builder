// ClosedCube OPT3001 1.1.2 against the opt3001 descriptor device (scripts/descriptor-pipeline step 3):
// IDs at 0x44 and nothing at 0x45; continuous auto-range at 800 ms; then a single-shot at manual range 0110b.
// "r" lines: library lux, exponent, mantissa.
#include <Wire.h>
#include <ClosedCube_OPT3001.h>

ClosedCube_OPT3001 opt;
ClosedCube_OPT3001 absent;

void show(const char *tag) {
  OPT3001 r = opt.readResult();
  Serial.print(tag); Serial.print(' '); Serial.print(r.lux, 4); Serial.print(' ');
  Serial.print(r.raw.Exponent); Serial.print(' '); Serial.print(r.raw.Result); Serial.print(' '); Serial.println(r.error);
}

void setup() {
  Serial.begin(115200);
  opt.begin(0x44);
  absent.begin(0x45);
  Serial.print("id "); Serial.print(opt.readManufacturerID()); Serial.print(' '); Serial.print(opt.readDeviceID());
  Serial.print(' '); Serial.println(absent.readManufacturerID());
  OPT3001_Config c;
  c.rawData = 0;
  c.RangeNumber = 0x0C;
  c.ConvertionTime = 1;
  c.Latch = 1;
  c.ModeOfConversionOperation = 0x03;
  Serial.print("write "); Serial.println(opt.writeConfig(c));
  delay(900);
  show("r1");
  Serial.println("ready1");
  delay(900);
  show("r2");
  Serial.println("ready2");
  delay(20);
  c.rawData = 0;
  c.RangeNumber = 0x06;
  c.ConvertionTime = 1;
  c.Latch = 1;
  c.ModeOfConversionOperation = 0x01;
  opt.writeConfig(c);
  delay(900);
  show("r3");
  Serial.print("conf "); Serial.println(opt.readConfig().rawData);
  Serial.println("DP done");
}

void loop() {}
