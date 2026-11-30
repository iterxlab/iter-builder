// model-matrix: SparkFun TMP102 Breakout 1.1.2 — examples/SparkFun_TMP102_Breakout_Example core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <SparkFunTMP102.h>
TMP102 sensor;
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!sensor.begin(0x48)) { MM_FAIL("begin"); return; }
  sensor.setFault(0);
  sensor.setAlertPolarity(1);
  sensor.setAlertMode(0);
  sensor.setConversionRate(3);   // 8 Hz
  sensor.setExtendedMode(1);     // 13-bit, -55..150 C
  sensor.setHighTempC(30.5);
  sensor.setLowTempC(28.0);
  sensor.wakeup();
  delay(400);
  Serial.print("MM first "); Serial.println(sensor.readTempC(), 4);
  delay(400);  // the runner changes the scene when it sees "MM first"
  Serial.print("MM second "); Serial.println(sensor.readTempC(), 4);
  Serial.print("MM limits "); Serial.print(sensor.readHighTempC(), 4); Serial.print(' '); Serial.println(sensor.readLowTempC(), 4);
  MM_DONE();
}
void loop() {}
