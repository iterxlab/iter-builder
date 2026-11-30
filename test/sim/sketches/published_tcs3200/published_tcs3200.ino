/*
 * [INPUT]: Arduino core digitalWrite, digitalRead and micros on UNO: OUT D2, S0 D4, S1 D5, S2 D6, S3 D7, OE D8.
 * [OUTPUT]: OUT edges counted over 100 ms (micros) with green photodiodes at 100 % scaling, then red at 20 %, then OE high (output disabled).
 * [POS]: Real firmware fixture for published.firmware.test.mjs; the test reads the tcs3200 output events the select lines cause.
 */
const uint8_t OUT_PIN = 2, S0 = 4, S1 = 5, S2 = 6, S3 = 7, OE = 8;
const uint8_t OUTPUTS[] = {S0, S1, S2, S3, OE};

/* Each setting is held for 50 ms, longer than the simulator's 33 ms publish window, so every setting is its own output event. */
void choose(uint8_t s0, uint8_t s1, uint8_t s2, uint8_t s3) {
  digitalWrite(S0, s0); digitalWrite(S1, s1); digitalWrite(S2, s2); digitalWrite(S3, s3);
  delay(50);
}

/* Edges on OUT in 100 ms = 2 x frequency / 10; a 50 % square wave at up to 33 kHz is well inside the digitalRead loop rate. */
unsigned edges() {
  unsigned long start = micros();
  unsigned n = 0;
  int last = digitalRead(OUT_PIN);
  while (micros() - start < 100000UL) {
    int now = digitalRead(OUT_PIN);
    if (now != last) { n++; last = now; }
  }
  return n;
}

void setup() {
  Serial.begin(115200);
  pinMode(OUT_PIN, INPUT);
  for (uint8_t pin : OUTPUTS) pinMode(pin, OUTPUT);
  digitalWrite(OE, LOW);
  choose(HIGH, HIGH, HIGH, HIGH);
  Serial.print("green "); Serial.println(edges());
  choose(HIGH, LOW, LOW, LOW);
  Serial.print("red "); Serial.println(edges());
  digitalWrite(OE, HIGH);
  delay(50);
  Serial.println("TCS done");
}

void loop() {}
