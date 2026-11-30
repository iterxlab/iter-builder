// 验证 ESP32 族的仿真时钟与固件时钟一致：每到 millis() 的 250 ms 整数倍翻转一次 GPIO6，主机记下的边沿时刻应当就是那个整数倍
const int TICK = 6;

void setup() {
  pinMode(TICK, OUTPUT);
  digitalWrite(TICK, LOW);
}

void loop() {
  static unsigned long next = 250;
  if (millis() < next) return;
  digitalWrite(TICK, (next / 250) & 1);
  next += 250;
}
