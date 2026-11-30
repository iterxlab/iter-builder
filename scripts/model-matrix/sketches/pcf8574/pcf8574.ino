// model-matrix: Adafruit PCF8574 1.1.2 - examples/pcf8574_output + pcf8574_buttonledtoggle core calls.
// P0 (output) is wired to MCU G0, P1 (input) is driven by MCU G1.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_PCF8574.h>
Adafruit_PCF8574 pcf;
void setup() {
  MM_BEGIN();
  Wire.begin();
  pinMode(MM_G0, INPUT);
  pinMode(MM_G1, OUTPUT);
  if (!pcf.begin(0x20, &Wire)) { MM_FAIL("begin"); return; }
  pcf.pinMode(0, OUTPUT);
  pcf.pinMode(1, INPUT);
  pcf.digitalWrite(0, LOW); delay(2); int outLow = digitalRead(MM_G0);
  pcf.digitalWrite(0, HIGH); delay(2); int outHigh = digitalRead(MM_G0);
  digitalWrite(MM_G1, LOW); delay(2); int inLow = pcf.digitalRead(1);
  digitalWrite(MM_G1, HIGH); delay(2); int inHigh = pcf.digitalRead(1);
  Serial.print("MM first "); Serial.print(outLow); Serial.print(' '); Serial.print(outHigh); Serial.print(' ');
  Serial.print(inLow); Serial.print(' '); Serial.println(inHigh);
  pcf.digitalWrite(0, LOW);
  MM_DONE();
}
void loop() {}
