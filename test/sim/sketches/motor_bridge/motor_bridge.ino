// 普通 digitalWrite/analogWrite 驱动两种 H 桥，四个 PWM 脚覆盖 UNO 的两类 PWM：
//   TB6612FNG：A 路 D7/D8 方向 + D5 PWM，B 路 D2/D4 方向 + D6 PWM（Timer0 快速 PWM）
//   DRV8833：A 路 D10 PWM / D12，B 路 D3 PWM / D13（Timer1、Timer2 相位修正 PWM）
// 300 ms 时 A 路改成制动、B 路 analogWrite(255)（Arduino 核心改走 digitalWrite HIGH，常高）
void setup() {
  pinMode(7, OUTPUT); pinMode(8, OUTPUT); pinMode(9, OUTPUT);
  pinMode(2, OUTPUT); pinMode(4, OUTPUT);
  pinMode(12, OUTPUT); pinMode(13, OUTPUT);
  digitalWrite(9, HIGH);
  digitalWrite(7, HIGH); digitalWrite(8, LOW);
  analogWrite(5, 64);
  digitalWrite(2, LOW); digitalWrite(4, HIGH);
  analogWrite(6, 191);
  digitalWrite(12, LOW);
  analogWrite(10, 192);
  digitalWrite(13, LOW);
  analogWrite(3, 64);
  delay(300);
  digitalWrite(8, HIGH);
  analogWrite(6, 255);
}

void loop() {}
