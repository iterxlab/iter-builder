// 电源与时钟不变量（AVR）：EEPROM 第 0 字节数上电次数（跨电源循环保留）；每到 millis() 的 20 ms 整数倍翻转 D13 并打印一行 "t <millis>"，
// 主机记下的边沿时刻与串口时刻应当就是“这次上电时刻 + millis”
#include <EEPROM.h>

const uint8_t TICK = 13;

void setup() {
  Serial.begin(115200);
  uint8_t n = EEPROM.read(0);
  if (n == 0xFF) n = 0;
  n++;
  EEPROM.write(0, n);
  Serial.print("boot ");
  Serial.print(n);
  Serial.print(" ms=");
  Serial.println(millis());
  pinMode(TICK, OUTPUT);
  digitalWrite(TICK, LOW);
}

void loop() {
  static unsigned long next = 20;
  unsigned long now = millis();
  if (now < next) return;
  digitalWrite(TICK, (next / 20) & 1);
  Serial.print("t ");
  Serial.println(now);
  next += 20;
}
