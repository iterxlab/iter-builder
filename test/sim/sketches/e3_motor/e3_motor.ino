// Arduino PWM drives a TB6612FNG channel; standby and both direction inputs exercise its truth table.
const uint8_t ain1 = 2, ain2 = 3, stby = 4, pwm = 5;

void setup() {
  Serial.begin(115200);
  pinMode(ain1, OUTPUT); pinMode(ain2, OUTPUT); pinMode(stby, OUTPUT);
  digitalWrite(stby, HIGH);
  digitalWrite(ain1, HIGH); digitalWrite(ain2, LOW);
  analogWrite(pwm, 255);
  delay(90);
  analogWrite(pwm, 128);
  delay(200);
  Serial.println("pwm stable");
#ifdef ARDUINO_ARCH_ESP32
  ledcDetach(pwm);
#endif
  pinMode(pwm, OUTPUT); digitalWrite(pwm, HIGH);
  digitalWrite(ain1, LOW); digitalWrite(ain2, HIGH);
  delay(160);
  Serial.println("reverse stable");
  digitalWrite(ain1, HIGH);
  delay(100);
  Serial.println("brake stable");
  digitalWrite(ain1, LOW);
  delay(100);
  Serial.println("off next");
  delay(120);
  Serial.println("E3 done");
}

void loop() {}