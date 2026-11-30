// ESP32-S3：ESP32Servo 3.x 原样使用（S3 上它优先走 MCPWM）；两只舵机落在同一 MCPWM 定时器的 A/B 发生器
#include <ESP32Servo.h>

Servo pan;
Servo tilt;

void setup() {
  Serial.begin(115200);
  pan.attach(7, 500, 2400);
  tilt.attach(15, 500, 2400);
  pan.write(90);
  tilt.write(30);
  Serial.println("servo-ok");
}

void loop() { delay(10); }
