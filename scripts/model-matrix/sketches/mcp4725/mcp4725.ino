// model-matrix: Adafruit MCP4725 2.0.2 - examples/trianglewave core calls (begin, setVoltage). VOUT is wired to MCU ADC0.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_MCP4725.h>
Adafruit_MCP4725 dac;
long readBack(uint16_t code) {
  dac.setVoltage(code, false);
  delay(2);
#ifdef ARDUINO_ARCH_ESP32
  return analogReadMilliVolts(MM_ADC0);
#else
  return analogRead(MM_ADC0);
#endif
}
void setup() {
  MM_BEGIN();
  Wire.begin();
#ifdef ARDUINO_ARCH_ESP32
  analogSetPinAttenuation(MM_ADC0, ADC_11db);
#endif
  if (!dac.begin(0x62)) { MM_FAIL("begin"); return; }
  long a = readBack(1024), b = readBack(3072), c = readBack(4095);
  Serial.print("MM first "); Serial.print(a); Serial.print(' '); Serial.print(b); Serial.print(' '); Serial.println(c);
  MM_DONE();
}
void loop() {}
