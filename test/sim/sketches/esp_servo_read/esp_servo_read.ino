// ESP32-S3：先读一次引脚（一次需要主机回复的调用），再 attach 舵机。
// ESP32Servo 3.2.1 的 MCPWM 路径越界读 ESP32PWM::timerCount[-1] 并拿它当循环上界；紧挨在它前面的是链接顺序上前一个目标文件的最后一个变量。
// 设备构建里那是 sketch 自己的 pan；固件替身夹在 sketch 与库之间时，读到的是替身的互斥量指针（第一次主机调用后非空），attach 空转约 10 亿次。
// 替身排在 sketch 之前链接后，这里与设备构建读到同一个变量，attach 照常返回。
#include <ESP32Servo.h>

Servo pan;

void setup() {
  Serial.begin(115200);
  pinMode(4, INPUT_PULLUP);
  Serial.printf("level=%d\n", digitalRead(4));
  pan.attach(7, 500, 2400);
  pan.write(90);
  Serial.println("servo-ok");
}

void loop() { delay(10); }
