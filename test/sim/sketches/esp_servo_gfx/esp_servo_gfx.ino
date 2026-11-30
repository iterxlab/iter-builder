// ESP32-S3：Adafruit GFX + ESP32Servo 3.2.1 原样使用。GFX 链进 SPI，链接器把全局 SPI 对象排在 ESP32PWM::timerCount 之前；
// ESP32Servo 在 MCPWM 路径上以 timerNum = -1 读 timerCount[-1]（越界，读到的是 SPI.paramLock 互斥量指针），
// checkFrequencyForSideEffects 因此循环约 10.7 亿次，attach 在实物上同样要卡几分钟。这里用 cpu 采样证明卡在哪
#include <Adafruit_GFX.h>
#include <ESP32Servo.h>

Servo pan;

void setup() {
  Serial.begin(115200);
  Serial.println("a0");
  pan.attach(7, 500, 2400);
  Serial.println("a1");
  pan.write(90);
}

void loop() { delay(10); }
