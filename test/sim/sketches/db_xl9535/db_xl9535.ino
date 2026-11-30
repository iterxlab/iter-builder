// Rob Tillaart TCA9555 0.4.4 (class TCA9535, PCA9535-family register map) against the xl9535 descriptor device (scripts/descriptor-pipeline step 3):
// begin() at 0x20 succeeds and at 0x21 fails; P00 output low/high seen on MCU pin 4; P10 input follows MCU pin 5;
// 16-bit write16/read16 use the register pairs (two bytes per transaction); polarity inversion flips only the read;
// INT (wired to MCU pin 6) asserts on an input change and clears when the port is read.
#include <Wire.h>
#include "TCA9555.h"

TCA9535 io(0x20);
TCA9535 absent(0x21);

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  pinMode(4, INPUT); pinMode(5, OUTPUT); digitalWrite(5, HIGH); pinMode(6, INPUT_PULLUP);
  Serial.print("begin "); Serial.print(io.begin()); Serial.print(' '); Serial.println(absent.begin());
  io.pinMode1(0, OUTPUT);
  io.write1(0, LOW); delay(2); int low = digitalRead(4);
  io.write1(0, HIGH); delay(2); int high = digitalRead(4);
  int inHigh = io.read1(8); digitalWrite(5, LOW); delay(2); int inLow = io.read1(8);
  Serial.print("pins "); Serial.print(low); Serial.print(' '); Serial.print(high); Serial.print(' ');
  Serial.print(inHigh); Serial.print(' '); Serial.println(inLow);
  io.write16(0xA5FE);
  Wire.beginTransmission(0x20); Wire.write(2); Wire.endTransmission(false); Wire.requestFrom(0x20, 2);
  int o0 = Wire.read(); int o1 = Wire.read();
  Serial.print("out16 "); Serial.print(o0); Serial.print(' '); Serial.println(o1);
  io.setPolarity(8, 1); int inverted = io.read1(8); io.setPolarity(8, 0);
  Serial.print("polarity "); Serial.println(inverted);
  io.read16(); int idle = digitalRead(6);
  digitalWrite(5, HIGH); delay(2); int asserted = digitalRead(6);
  io.read8(1); int cleared = digitalRead(6);
  Serial.print("int "); Serial.print(idle); Serial.print(' '); Serial.print(asserted); Serial.print(' '); Serial.println(cleared);
  Serial.println("DP done");
}
void loop() {}
