/*
 * [INPUT]: UNO. A JQ8400/DY-SV5W 0xAA serial player on SoftwareSerial (RX D7, TX D6), a SYN6288 on SoftwareSerial (RX D9, TX D8),
 *          and a DY one-key-one-song trigger player on D2 (IO0) and D3 (IO1). Frames are written by hand from the manuals, as their users do.
 * [OUTPUT]: the JQ status/total/current replies around playing track 2, the SYN6288 single-byte replies around speaking a GB2312 text,
 *           and the trigger player pulsed on IO1; ends with "players done".
 * [POS]: Real firmware fixture for players.firmware.test.mjs.
 */
#include <SoftwareSerial.h>

SoftwareSerial jq(7, 6);
SoftwareSerial tts(9, 8);

void jqSend(uint8_t cmd, const uint8_t *data, uint8_t len) {
  uint8_t sum = 0xAA + cmd + len;
  jq.write(0xAA); jq.write(cmd); jq.write(len);
  for (uint8_t i = 0; i < len; i++) { jq.write(data[i]); sum += data[i]; }
  jq.write(sum);
}

/* Read one AA reply: AA CMD LEN DATA... SM; returns the 16-bit value of its data, -1 on timeout or a bad sum. */
long jqReply(uint8_t cmd) {
  uint8_t buf[8]; uint8_t n = 0; uint32_t t = millis();
  while (millis() - t < 200) {
    if (!jq.available()) continue;
    uint8_t b = jq.read();
    if (n == 0 && b != 0xAA) continue;
    buf[n++] = b;
    if (n >= 3 && n == 4 + buf[2]) {
      uint8_t sum = 0;
      for (uint8_t i = 0; i < n - 1; i++) sum += buf[i];
      if (sum != buf[n - 1] || buf[1] != cmd) return -1;
      return buf[2] == 1 ? buf[3] : ((long)buf[3] << 8) | buf[4];
    }
  }
  return -1;
}

long jqQuery(uint8_t cmd) { jq.listen(); jqSend(cmd, nullptr, 0); return jqReply(cmd); }

void ttsSpeak(const uint8_t *text, uint8_t len) {
  uint8_t head[5] = {0xFD, 0x00, (uint8_t)(len + 3), 0x01, 0x00};  // GB2312, no background music
  uint8_t x = 0;
  for (uint8_t i = 0; i < 5; i++) { tts.write(head[i]); x ^= head[i]; }
  for (uint8_t i = 0; i < len; i++) { tts.write(text[i]); x ^= text[i]; }
  tts.write(x);
}

int ttsByte(uint16_t ms) { uint32_t t = millis(); while (millis() - t < ms) if (tts.available()) return tts.read(); return -1; }

void setup() {
  Serial.begin(115200);
  jq.begin(9600); tts.begin(9600);
  pinMode(2, OUTPUT); pinMode(3, OUTPUT); digitalWrite(2, HIGH); digitalWrite(3, HIGH);
  delay(100);

  Serial.print(F("jq total ")); Serial.println(jqQuery(0x0C));
  const uint8_t vol[] = {25}; jqSend(0x13, vol, 1);
  const uint8_t track[] = {0x00, 0x02}; jqSend(0x07, track, 2);
  delay(50);
  Serial.print(F("jq status ")); Serial.println(jqQuery(0x01));
  Serial.print(F("jq current ")); Serial.println(jqQuery(0x0D));

  tts.listen();
  const uint8_t text[] = {0xC4, 0xE3, 0xBA, 0xC3};  // "你好" in GB2312
  ttsSpeak(text, sizeof(text));
  Serial.print(F("tts ack ")); Serial.println(ttsByte(100), HEX);
  Serial.print(F("tts end ")); Serial.println(ttsByte(2000), HEX);

  digitalWrite(3, LOW); delay(60); digitalWrite(3, HIGH);
  delay(100);
  Serial.println(F("players done"));
}

void loop() {}
