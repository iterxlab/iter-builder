#include <Wire.h>
#include <Adafruit_PWMServoDriver.h>
Adafruit_PWMServoDriver pwm;
void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  pinMode(4, INPUT); pinMode(5, OUTPUT); digitalWrite(5, LOW);
  Serial.print("begin "); Serial.println(pwm.begin());
  pwm.setOscillatorFrequency(25000000); pwm.setPWMFreq(244.140625);
  pwm.setPWM(0, 0, 1024); pwm.setPWM(1, 1024, 2048);
  bool sawHigh = false, sawLow = false;
  for (int n = 0; n < 300; n++) { if (digitalRead(4)) sawHigh = true; else sawLow = true; delayMicroseconds(100); }
  Serial.print("pwm "); Serial.print(pwm.readPrescale()); Serial.print(' '); Serial.print(sawLow); Serial.print(' '); Serial.println(sawHigh);
  pwm.setPin(0, 4095); delay(2); int fullOn = digitalRead(4);
  pwm.setPin(0, 0); delay(2); int fullOff = digitalRead(4);
  pwm.setPin(0, 4095); digitalWrite(5, HIGH); delay(2); int disabled = digitalRead(4);
  Serial.print("levels "); Serial.print(fullOn); Serial.print(' '); Serial.print(fullOff); Serial.print(' '); Serial.println(disabled);
  Adafruit_PWMServoDriver absent(0x41); Serial.print("absent "); Serial.println(absent.begin());
  Serial.println("power-off"); delay(50);
  Wire.beginTransmission(0x40); Serial.print("off "); Serial.println(Wire.endTransmission() != 0);
  Serial.println("power-on"); delay(50);
  Serial.print("restored "); Serial.println(pwm.begin());
  Serial.println("register-pins done");
}
void loop() {}
