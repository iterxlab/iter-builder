// model-matrix: SparkFun MAX3010x 1.1.2 - examples/Example1_Basic_Readings + Example3_Temperature core calls.
#include "mm_pins.h"
#include <Wire.h>
#include <MAX30105.h>
MAX30105 sensor;
void sample(const char *tag, bool temperature) {
  sensor.clearFIFO();
  uint32_t red = sensor.getRed();
  uint32_t ir = sensor.getIR();
  float t = temperature ? sensor.readTemperature() : 0;  // read everything before printing: the runner changes the scene as soon as "MM first" appears
  Serial.print("MM "); Serial.print(tag); Serial.print(' '); Serial.print(red); Serial.print(' '); Serial.print(ir);
  if (temperature) { Serial.print(' '); Serial.print(t, 4); }
  Serial.println();
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!sensor.begin(Wire, I2C_SPEED_FAST)) { MM_FAIL("begin"); return; }
  // powerLevel 0x1F (6.2 mA), sampleAverage 1, ledMode 2 (Red+IR), sampleRate 100, pulseWidth 411, adcRange 16384
  sensor.setup(0x1F, 1, 2, 100, 411, 16384);
  delay(50);
  sample("first", true);
  delay(150);  // the runner changes the scene when it sees "MM first"
  sample("second", true);
  sensor.setPulseAmplitudeRed(0x0A);
  delay(50);
  sample("third", false);
  MM_DONE();
}
void loop() {}
