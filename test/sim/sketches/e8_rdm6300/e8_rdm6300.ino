/*
 * [INPUT]: Mega 2560 Serial1 (RX1 = D19 only; the reader has no receive line) at 9600: an RDM6300 125 kHz reader.
 * [OUTPUT]: "card <10 hex> ok|bad" per frame (02 + 10 ASCII hex + 2 ASCII hex XOR checksum + 03).
 * [POS]: Real firmware fixture for uart-event.firmware.test.mjs; the parser follows the RDM6300 specification frame.
 */
char buf[14]; uint8_t got = 0; uint8_t cards = 0;

uint8_t hexByte(const char *s) {
  char t[3] = {s[0], s[1], 0};
  return (uint8_t)strtoul(t, nullptr, 16);
}

void setup() {
  Serial.begin(115200);
  Serial1.begin(9600);
  Serial.println("reader");
}

void loop() {
  while (Serial1.available()) {
    char c = Serial1.read();
    if (got == 0 && c != 0x02) continue;
    buf[got++] = c;
    if (got < 14) continue;
    got = 0;
    if (buf[13] != 0x03) continue;
    uint8_t x = 0;
    for (uint8_t i = 0; i < 5; i++) x ^= hexByte(buf + 1 + 2 * i);
    Serial.print("card ");
    for (uint8_t i = 1; i <= 10; i++) Serial.print(buf[i]);
    Serial.println(x == hexByte(buf + 11) ? " ok" : " bad");
    if (++cards == 2) Serial.println("rfid done");
  }
}
