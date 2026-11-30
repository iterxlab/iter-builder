// 按键跟随 LED、硬件 PWM、ADC：验证 GPIO 输入（含内部上拉）、定时器 PWM 输出和模拟输入
void setup() {
  Serial.begin(115200);
  pinMode(2, INPUT_PULLUP);
  pinMode(13, OUTPUT);
  analogWrite(9, 64);
}

void loop() {
  digitalWrite(13, digitalRead(2) == LOW ? HIGH : LOW);
  static unsigned long last = 0;
  if (millis() - last >= 50) {
    last = millis();
    Serial.print("A0=");
    Serial.println(analogRead(A0));
  }
}
