// model-matrix case tmp275: I2C Temperature Sensors derived from the LM75 1.0.3 (jeremycole) — examples/simple + thresholds; class TI_TMP275.
#define MM_SENSOR_CLASS TI_TMP275
#define MM_SET_RESOLUTION 1
#include "mm_pins.h"
#include <Wire.h>
#include <Temperature_LM75_Derived.h>
MM_SENSOR_CLASS sensor;
void setup() {
  MM_BEGIN();
  Wire.begin();
#if MM_SET_RESOLUTION
  sensor.setResolution(MM_SENSOR_CLASS::Resolution_12_bits);
#endif
  sensor.setTemperatureHighC(30.5);
  sensor.setTemperatureLowC(28.0);
  delay(500);  // let a conversion at the configured resolution finish
  Serial.print("MM first "); Serial.println(sensor.readTemperatureC(), 4);
  delay(500);  // the runner changes the scene when it sees "MM first"
  Serial.print("MM second "); Serial.println(sensor.readTemperatureC(), 4);
  Serial.print("MM limits "); Serial.print(sensor.readTemperatureHighC(), 4); Serial.print(' '); Serial.println(sensor.readTemperatureLowC(), 4);
  MM_DONE();
}
void loop() {}
