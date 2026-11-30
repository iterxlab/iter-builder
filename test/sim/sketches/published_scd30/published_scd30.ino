/*
 * [INPUT]: SparkFun SCD30 Arduino Library 1.0.20 over Wire (UNO A4/A5, ESP32-C3 GPIO8/GPIO9) at the SCD30 address 0x61.
 * [OUTPUT]: begin() (start continuous measurement, 2 s interval, ASC off), then a 3 s interval, 120 m altitude and 1013 mbar ambient
 *           pressure, one measurement read out, and the measurement stopped.
 * [POS]: Real firmware fixture for published.firmware.test.mjs; the test reads the scd30 status events the firmware's commands cause.
 */
#include <Wire.h>
#include <SparkFun_SCD30_Arduino_Library.h>

SCD30 scd;

void setup() {
  Serial.begin(115200);
  Wire.begin();
  if (!scd.begin()) { Serial.println("no scd30"); return; }
  scd.setMeasurementInterval(3);
  scd.setAltitudeCompensation(120);
  scd.setAmbientPressure(1013);
  Serial.println("configured");
  unsigned long start = millis();
  while (!scd.dataAvailable()) {
    if (millis() - start > 10000) { Serial.println("no data"); return; }
    delay(100);
  }
  if (!scd.readMeasurement()) { Serial.println("no read"); return; }
  Serial.print("co2 "); Serial.println(scd.getCO2());
  scd.StopMeasurement();
  Serial.println("SCD done");
}

void loop() {}
