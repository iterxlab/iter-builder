/*
 * [INPUT]: Arduino-ESP32 3.x LEDC API（ledcAttach / ledcWrite），小车常见写法：两路 20 kHz 8 位 PWM 接 TB6612 的 PWMA/PWMB。
 * [OUTPUT]: 300 ms 后两路正转、占空 106/256；ledc-tb6612.firmware.test.mjs 从 h-bridge 模型取证。
 * [POS]: ESP32-C3 上 ledcAttach/ledcWrite PWM 输出驱动 TB6612 的回归固件。
 * [PROTOCOL]: 变更时更新此头部。
 */
const int LIN1 = 6, LIN2 = 7, LPWM = 10, RIN1 = 3, RIN2 = 4, RPWM = 5;
void setMotor(int pwm, int a, int b, int v) {
  digitalWrite(a, v > 0 ? HIGH : LOW); digitalWrite(b, LOW); ledcWrite(pwm, v > 0 ? v : 0);
}
unsigned long t0; bool done = false;
void setup() {
  pinMode(LIN1, OUTPUT); pinMode(LIN2, OUTPUT); pinMode(RIN1, OUTPUT); pinMode(RIN2, OUTPUT);
  ledcAttach(LPWM, 20000, 8); ledcAttach(RPWM, 20000, 8);
  setMotor(LPWM, LIN1, LIN2, 0); setMotor(RPWM, RIN1, RIN2, 0);
  t0 = millis();
}
void loop() {
  if (!done && millis() - t0 > 300) { done = true; setMotor(LPWM, LIN1, LIN2, 106); setMotor(RPWM, RIN1, RIN2, 106); }
  delay(5);
}
