// model-matrix: Arduino core analog input — examples/01.Basics/AnalogReadSerial (ESP32: analogReadMilliVolts).
#include "mm_pins.h"
long readMv() {
#if defined(ARDUINO_ARCH_AVR)
  return (long)analogRead(MM_ADC0) * 5000L / 1024L;
#else
  return (long)analogReadMilliVolts(MM_ADC0);
#endif
}
void setup() {
  MM_BEGIN();
  delay(50);
  long v1 = readMv();
  Serial.print("MM first "); Serial.println(v1);
  delay(200);
  long v2 = readMv();
  Serial.print("MM second "); Serial.println(v2);
  MM_DONE();
}
void loop() {}
