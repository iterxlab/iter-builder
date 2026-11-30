/*
 * [INPUT]: UNO SoftwareSerial (RX D2, TX D3) to an HC-05; KEY on D4, STATE on D5.
 * [OUTPUT]: AT mode at 38400 with KEY high from power-up (AT, AT+VERSION?, AT+NAME=, AT+UART?), then data mode at 9600 after a power cycle with KEY low:
 *           waits for STATE high (a phone connects), prints each received line and answers "ack <line>" over the link.
 * [POS]: Real firmware fixture for uart-bridge.firmware.test.mjs (plain SoftwareSerial, as HC-05 tutorials do).
 */
#include <SoftwareSerial.h>

SoftwareSerial bt(2, 3);

String reply(const char *cmd) {
  bt.print(cmd); bt.print("\r\n");
  String out; unsigned long start = millis();
  while (millis() - start < 300) { while (bt.available()) out += (char)bt.read(); }
  out.replace("\r\n", "|");
  return out;
}

void setup() {
  Serial.begin(115200);
  pinMode(4, OUTPUT); digitalWrite(4, HIGH);
  pinMode(5, INPUT);
  Serial.println("key high");
  delay(500);
  bt.begin(38400);
  Serial.print("at "); Serial.println(reply("AT"));
  Serial.print("version "); Serial.println(reply("AT+VERSION?"));
  Serial.print("name "); Serial.println(reply("AT+NAME=Gate"));
  Serial.print("uart "); Serial.println(reply("AT+UART?"));
  digitalWrite(4, LOW);
  Serial.println("repower");
  delay(500);
  bt.begin(9600);
  Serial.println("waiting link");
  while (digitalRead(5) == LOW) {}
  Serial.println("linked");
}

String line;
void loop() {
  while (bt.available()) {
    char c = bt.read();
    if (c != '\n') { line += c; continue; }
    Serial.print("got "); Serial.println(line);
    bt.print("ack "); bt.print(line); bt.print('\n');
    if (line == "bye") Serial.println("BT done");
    line = "";
  }
}
