// model-matrix: Adafruit PWM Servo Driver 3.0.3 - examples/servo + pwmtest core calls. OUT0 is wired to MCU G0.
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_PWMServoDriver.h>
Adafruit_PWMServoDriver pwm;
void setup() {
  MM_BEGIN();
  Wire.begin();
  pinMode(MM_G0, INPUT);
  if (!pwm.begin()) { MM_FAIL("begin"); return; }
  pwm.setOscillatorFrequency(25000000);
  pwm.setPWMFreq(50);
  delay(10);
  pwm.setPin(0, 4095); delay(5); int fullOn = digitalRead(MM_G0);
  pwm.setPin(0, 0); delay(5); int fullOff = digitalRead(MM_G0);
  Serial.print("MM first "); Serial.print(pwm.readPrescale()); Serial.print(' ');
  Serial.print(fullOn); Serial.print(' '); Serial.println(fullOff);
  pwm.setPWM(0, 0, 2048);
  delay(50);
  MM_DONE();
}
void loop() {}
