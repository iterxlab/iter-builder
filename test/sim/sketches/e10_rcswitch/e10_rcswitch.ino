/*
 * [INPUT]: rc-switch 2.6.4 on UNO: a FS1000A transmitter on D10, an XD-RF-5V / RXB6 receiver DATA on D2 (interrupt 0).
 * [OUTPUT]: sends 5393/24 bits with protocol 1 and 0x2A5/12 bits with protocol 6 (10 repeats each, the library default), prints "sent";
 *           then prints "got <value> <bits> <protocol>" each time the receiver decodes a code different from the previous one
 *           (rc-switch reports a held / repeated code several times); "RF done" after two different codes.
 * [POS]: Real firmware fixture for ook.firmware.test.mjs.
 */
#include <RCSwitch.h>

RCSwitch tx;
RCSwitch rx;
int received = 0;
unsigned long previous = 0;

void setup() {
  Serial.begin(115200);
  tx.enableTransmit(10);
  tx.send(5393, 24);
  tx.setProtocol(6);
  tx.send(0x2A5, 12);
  Serial.println("sent");
  rx.enableReceive(0);
}

void loop() {
  if (!rx.available()) return;
  unsigned long value = rx.getReceivedValue();
  if (value == previous) { rx.resetAvailable(); return; }
  previous = value;
  Serial.print("got "); Serial.print(rx.getReceivedValue()); Serial.print(' ');
  Serial.print(rx.getReceivedBitlength()); Serial.print(' '); Serial.println(rx.getReceivedProtocol());
  rx.resetAvailable();
  if (++received == 2) Serial.println("RF done");
}
