#include <Arduino.h>

void setup() {
  pinMode(3, OUTPUT);
  digitalWrite(3, LOW);
}

void loop() {
  static uint32_t started = 0;
  static bool pwm = false;
  const uint32_t now = millis();
  if (!started && analogReadMilliVolts(4) > 1200) {
    started = now;
    digitalWrite(3, HIGH);
  }
  if (started && !pwm && now - started >= 300) digitalWrite(3, LOW);
  if (!pwm && now >= 1000) {
    pwm = true;
    analogWrite(3, 64);
  }
  delay(1);
}
