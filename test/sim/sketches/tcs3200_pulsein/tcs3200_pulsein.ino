/*
 * [INPUT]: Arduino core pulseIn on UNO: OUT D8, S0 D2, S1 D3, S2 D4, S3 D5 (20 % scaling).
 * [OUTPUT]: low pulse widths of the TCS3200 OUT square wave, measured twice per photodiode: pulseIn with interrupts on (tutorial code)
 *           and pulseIn inside noInterrupts() (no ISR can run inside the counting loop). Serial is flushed first, so with interrupts on
 *           only the Timer0 overflow ISR (millis) can steal cycles from the counting loop.
 * [POS]: Real firmware fixture for published.firmware.test.mjs: separates the model frequency from the AVR core pulseIn behaviour.
 */
const uint8_t OUT_PIN = 8;
void choose(uint8_t s2, uint8_t s3) { digitalWrite(4, s2); digitalWrite(5, s3); delay(20); }
void row(const char *tag) {
  for (uint8_t i = 0; i < 4; i++) {
    Serial.flush();  // no USART TX interrupt during the measurement: only the Timer0 overflow ISR remains
    unsigned long on = pulseIn(OUT_PIN, LOW, 100000UL);
    noInterrupts();
    unsigned long off = pulseIn(OUT_PIN, LOW, 100000UL);
    interrupts();
    Serial.print(tag); Serial.print(' '); Serial.print(on); Serial.print(' '); Serial.println(off);
  }
}
void setup() {
  Serial.begin(115200);
  for (uint8_t pin = 2; pin <= 5; pin++) pinMode(pin, OUTPUT);
  pinMode(OUT_PIN, INPUT);
  digitalWrite(2, HIGH); digitalWrite(3, LOW);
  choose(LOW, LOW); row("red");
  choose(HIGH, LOW); row("clear");
  Serial.println("TCS done");
}
void loop() {}
