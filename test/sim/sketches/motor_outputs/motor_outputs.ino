// Drive a fan, an ESC, a linear actuator, a geared motor with encoder and a three-phase bridge, and read their feedback pins.
#if defined(ARDUINO_ARCH_AVR)
constexpr uint8_t fan = 3, tach = 2, esc = 4, m1 = 7, m2 = 8, encA = 5, pot = A0, phase[3] = {9, 10, 11};
#else
constexpr uint8_t fan = 3, tach = 1, esc = 4, m1 = 5, m2 = 6, encA = 7, pot = 0, phase[3] = {8, 9, 10};
#endif

int potMilliVolts() {
#if defined(ARDUINO_ARCH_AVR)
  return analogRead(pot) * 5000L / 1023;
#else
  return analogReadMilliVolts(pot);
#endif
}

const uint8_t steps[6][3] = {{1, 0, 0}, {1, 1, 0}, {0, 1, 0}, {0, 1, 1}, {0, 0, 1}, {1, 0, 1}};

void frames(int count, int us) {
  for (int i = 0; i < count; i++) {
    digitalWrite(esc, HIGH);
    delayMicroseconds(us);
    digitalWrite(esc, LOW);
    delay(18);
  }
}

// Count level changes of two pins for half a second.
void feedback() {
  int fanEdges = 0, encoderEdges = 0;
  int a = digitalRead(tach), b = digitalRead(encA);
  const unsigned long start = millis();
  while (millis() - start < 500) {
    const int x = digitalRead(tach), y = digitalRead(encA);
    if (x != a) { a = x; fanEdges++; }
    if (y != b) { b = y; encoderEdges++; }
  }
  Serial.print("fan=");
  Serial.print(fanEdges);
  Serial.print(" encoder=");
  Serial.println(encoderEdges);
}

void setup() {
  Serial.begin(115200);
  pinMode(tach, INPUT_PULLUP);
  pinMode(encA, INPUT);
  pinMode(esc, OUTPUT);
  pinMode(m1, OUTPUT);
  pinMode(m2, OUTPUT);
  for (uint8_t p : phase) pinMode(p, OUTPUT);
  analogWrite(fan, 128);
  digitalWrite(m2, LOW);
  digitalWrite(m1, HIGH);
  frames(15, 1000);
  frames(25, 1500);
  feedback();
  digitalWrite(m1, LOW);
  Serial.print("pot=");
  Serial.println(potMilliVolts());
  Serial.println("commutate");
  for (int i = 0;; i++) {
    for (int k = 0; k < 3; k++) digitalWrite(phase[k], steps[i % 6][k]);
    delay(2);
  }
}

void loop() {}
