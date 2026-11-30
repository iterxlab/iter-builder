// model-matrix: Adafruit MCP23017 2.3.2 - examples/mcp23xxx_blink + mcp23xxx_button core calls.
// GPA0 (pin 0, output) is wired to MCU G0, GPB0 (pin 8, input with pull-up) is driven by MCU G1.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_MCP23X17.h>
Adafruit_MCP23X17 mcp;
void setup() {
  MM_BEGIN();
  Wire.begin();
  pinMode(MM_G0, INPUT);
  pinMode(MM_G1, OUTPUT);
  if (!mcp.begin_I2C(0x20, &Wire)) { MM_FAIL("begin"); return; }
  mcp.pinMode(0, OUTPUT);
  mcp.pinMode(8, INPUT_PULLUP);
  mcp.digitalWrite(0, LOW); delay(2); int outLow = digitalRead(MM_G0);
  mcp.digitalWrite(0, HIGH); delay(2); int outHigh = digitalRead(MM_G0);
  digitalWrite(MM_G1, LOW); delay(2); int inLow = mcp.digitalRead(8);
  digitalWrite(MM_G1, HIGH); delay(2); int inHigh = mcp.digitalRead(8);
  Serial.print("MM first "); Serial.print(outLow); Serial.print(' '); Serial.print(outHigh); Serial.print(' ');
  Serial.print(inLow); Serial.print(' '); Serial.println(inHigh);
  mcp.digitalWrite(0, LOW);
  MM_DONE();
}
void loop() {}
