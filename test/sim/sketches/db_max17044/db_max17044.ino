// SparkFun MAX1704x Fuel Gauge Arduino Library 1.0.4 against the max17044 descriptor device (2-cell, 2.50 mV/LSB) (scripts/descriptor-pipeline step 3):
// begin() (reads VERSION), VCELL and SOC after the first conversions, new values after the host changes the scenario,
// setThreshold(20) and getAlert(true) once SOC is below it, then quickStart().
#include <Wire.h>
#include <SparkFun_MAX1704x_Fuel_Gauge_Arduino_Library.h>

SFE_MAX1704X lipo(MAX1704X_MAX17044);

void show(const char *tag) {
  Serial.print(tag); Serial.print(' '); Serial.print(lipo.getVoltage(), 5); Serial.print(' '); Serial.println(lipo.getSOC(), 5);
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  Serial.print("begin "); Serial.println(lipo.begin());
  delay(300);
  show("a");
  Serial.println("ready1"); delay(20);
  lipo.setThreshold(20);
  delay(1100);  // two 500 ms VCELL averages: the second one sees only the new voltage
  show("b");
  Serial.print("alert "); Serial.print(lipo.getAlert(true)); Serial.print(' '); Serial.println(lipo.getAlert(false));
  lipo.quickStart();
  delay(300);
  show("c");
  Serial.println("DP done");
}

void loop() {}
