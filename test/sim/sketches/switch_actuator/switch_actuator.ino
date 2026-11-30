// Drive a low-active buzzer and a high-active relay for the same two intervals.
#if defined(ARDUINO_ARCH_AVR)
constexpr uint8_t buzzer = 7, relay = 8;
#elif defined(CONFIG_IDF_TARGET_ESP32)
constexpr uint8_t buzzer = 25, relay = 26;
#else
constexpr uint8_t buzzer = 7, relay = 10;
#endif

void pulse(unsigned long us) {
  digitalWrite(buzzer, LOW);
  digitalWrite(relay, HIGH);
  const unsigned long start = micros();
  while (micros() - start < us) {}
  digitalWrite(relay, LOW);
  digitalWrite(buzzer, HIGH);
}

void setup() {
  pinMode(buzzer, OUTPUT);
  digitalWrite(buzzer, HIGH);
  pinMode(relay, OUTPUT);
  digitalWrite(relay, LOW);
  delay(30);
  pulse(150000);
  delay(30);
  pulse(350000);
}

void loop() { delay(10); }
