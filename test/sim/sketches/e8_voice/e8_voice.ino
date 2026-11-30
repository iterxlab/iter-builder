/*
 * [INPUT]: UNO SoftwareSerial RX D2 (TX D3 left unconnected in the circuit) at 9600: a voice module whose platform-configured frames are AA 55 <id> 55 AA.
 * [OUTPUT]: "cmd <id>" for each whole frame; LED on D13 on for command 1 and off for command 2.
 * [POS]: Real firmware fixture for uart-event.firmware.test.mjs (hand-written frame parser, as vendor voice-module sketches do).
 */
#include <SoftwareSerial.h>

SoftwareSerial voice(2, 3);
uint8_t frame[5]; uint8_t got = 0;

void setup() {
  Serial.begin(115200);
  voice.begin(9600);
  pinMode(13, OUTPUT);
  Serial.println("listening");
}

void loop() {
  while (voice.available()) {
    uint8_t b = voice.read();
    if (got == 0 && b != 0xAA) continue;
    if (got == 1 && b != 0x55) { got = 0; continue; }
    frame[got++] = b;
    if (got == 5) {
      got = 0;
      if (frame[3] != 0x55 || frame[4] != 0xAA) continue;
      Serial.print("cmd "); Serial.println(frame[2]);
      if (frame[2] == 1) digitalWrite(13, HIGH);
      if (frame[2] == 2) { digitalWrite(13, LOW); Serial.println("voice done"); }
    }
  }
}
