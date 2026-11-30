// ENS160 - Adafruit Fork 3.0.1 (ScioSense ENS160 driver): wrong address, part ID and firmware version, STANDARD mode readings, then power loss.
#include <Wire.h>
#include <ScioSense_ENS160.h>
ScioSense_ENS160 wrong(ENS160_I2CADDR_0);
ScioSense_ENS160 ens(ENS160_I2CADDR_1);

void show(const char *tag, bool ok) {
  Serial.print(tag); Serial.print(' '); Serial.print(ok); Serial.print(' '); Serial.print(ens.getAQI());
  Serial.print(' '); Serial.print(ens.getTVOC()); Serial.print(' '); Serial.println(ens.geteCO2());
}

void setup() {
  Serial.begin(115200);
  Serial.println(wrong.begin() ? "wrong ack" : "wrong nack");
  Serial.println(ens.begin() ? "begin ok" : "begin failed");
  Serial.print("fw "); Serial.print(ens.getMajorRev()); Serial.print('.'); Serial.print(ens.getMinorRev()); Serial.print('.'); Serial.println(ens.getBuild());
  Serial.println(ens.setMode(ENS160_OPMODE_STD) ? "standard ok" : "standard failed");
  ens.set_envdata(30.0, 40.0);
  show("first", ens.measure(true));
  Serial.println("first done");
  show("second", ens.measure(true));
  Serial.println("second done");
  delay(50);
  show("off", ens.measure(false));
  Serial.println("CM done");
}

void loop() {}
