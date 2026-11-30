// RP2040 panic：GP2/GP3 属于 I2C1（Wire1），配给 Wire 时 arduino-pico 在 setSDA 处 panic；
// panic 文字默认不进 Serial，串口停在 before，结果 warnings 里应有 driver panic 与消息原文
#include <Wire.h>
void setup() {
  Serial.begin(115200);
  delay(100);
  Serial.println("before");
  Wire.setSDA(2);
  Wire.setSCL(3);
  Wire.begin();
  Serial.println("after");
}
void loop() { delay(100); }
