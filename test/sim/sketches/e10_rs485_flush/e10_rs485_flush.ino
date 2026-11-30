/*
 * [INPUT]: a MAX485 module on the UNO hardware Serial (DI <- D1, RO -> D0) at 9600 with DE and /RE on D2.
 * [OUTPUT]: on the bus: "OK" sent the right way (DE high, write, Serial.flush(), DE low), then "NO" with DE dropped right after Serial.write()
 *           (the classic bug: the bytes are still in the USART when the driver is disabled).
 * [POS]: Real firmware fixture for transceiver.firmware.test.mjs (driver enable timing against the AVR USART's real frame timing).
 */
const int DE_RE = 2;

void setup() {
  pinMode(DE_RE, OUTPUT);
  digitalWrite(DE_RE, LOW);
  Serial.begin(9600);
  delay(10);
  digitalWrite(DE_RE, HIGH);
  Serial.write("OK");
  Serial.flush();
  digitalWrite(DE_RE, LOW);
  delay(10);
  digitalWrite(DE_RE, HIGH);
  Serial.write("NO");
  digitalWrite(DE_RE, LOW);
}

void loop() {}
