/*
 * [INPUT]: Classic ESP32, Serial1 and Serial2; Arduino core APIs only.
 * [OUTPUT]: "one ..." (then "rate 9600" when the bytes were spaced at that rate) / "two ..." from two UARTs opened with an RX pin only, "txonly n" after a command sent with setPins naming TX later, "both OK" from a UART with both pins, then "uart done".
 * [POS]: Real firmware fixture for esp-uart-directions.firmware.test.mjs.
 */
/* Prints what arrived and returns the time from the first to the last byte in ms */
static uint32_t printText(HardwareSerial &port, const char *name, uint32_t waitMs) {
  char text[32]; uint8_t n = 0;
  uint32_t start = millis(), first = 0, last = 0;
  while (millis() - start < waitMs) {
    while (port.available()) { char c = port.read(); last = millis(); if (!first) first = last; if (n < sizeof text - 1 && c >= ' ') text[n++] = c; }
    delay(1);
  }
  text[n] = 0;
  Serial.print(name); Serial.print(' '); Serial.println(text);
  return last - first;
}

void setup() {
  Serial.begin(115200);
  /* RX only, two UARTs at different rates */
  Serial1.begin(9600, SERIAL_8N1, 16, -1);
  Serial2.begin(115200, SERIAL_8N1, 18, -1);
  Serial.println("listening");
  uint32_t span = printText(Serial1, "one", 250);
  /* fourteen bytes: 13.5 ms at 9600 baud, 1.1 ms at the rate of the other UART */
  Serial.println(span >= 11 && span <= 17 ? "rate 9600" : "rate wrong");
  printText(Serial2, "two", 50);
  /* TX only: the pin is named after begin(), the rate must stay 9600 */
  Serial1.setPins(-1, 17);
  Serial1.print("#1P1600T100D0\r\n");
  delay(250);
  Serial.print("txonly "); Serial.println(Serial1.available());
  /* both pins */
  Serial2.end();
  Serial2.begin(9600, SERIAL_8N1, 22, 21);
  Serial2.print("#2P1700T100D0\r\n");
  printText(Serial2, "both", 250);
  Serial.println("uart done");
}

void loop() { delay(10); }
