/*
 * [INPUT]: IRremote 4.7.1 on UNO, IR LED on D3 (software-generated 38 kHz carrier, the AVR default).
 * [OUTPUT]: sends NEC address 0x10 command 0x2F with one repeat, then extended NEC address 0x1234 command 0x55; prints "IR done".
 * [POS]: Real firmware fixture for ook.firmware.test.mjs (ir-transmitter).
 */
#include <IRremote.hpp>

void setup() {
  Serial.begin(115200);
  IrSender.begin(3);
  IrSender.sendNEC(0x10, 0x2F, 1);
  delay(200);
  IrSender.sendNEC(0x1234, 0x55, 0);
  delay(100);
  Serial.println("IR done");
}

void loop() {}
