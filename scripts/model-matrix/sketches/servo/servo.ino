// model-matrix: Servo (UNO) / ESP32Servo (ESP32) — examples/Sweep core calls: attach, write(90), write(45).
#include "mm_pins.h"
#if defined(ARDUINO_ARCH_ESP32)
#include <ESP32Servo.h>
#else
#include <Servo.h>
#endif
Servo servo;
void setup() {
  MM_BEGIN();
  servo.attach(MM_PWM0);
  servo.write(90);
  delay(500);
  Serial.println("MM wrote 90");
  servo.write(45);
  delay(500);
  Serial.println("MM wrote 45");
  MM_DONE();
}
void loop() {}
