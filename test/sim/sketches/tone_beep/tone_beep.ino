// UNO（Timer2 翻转引脚）与 ESP32-C3（LEDC）：100 ms 时一声 80 ms、2 kHz 的提示音，400 ms 时一声 500 ms、1 kHz 的结束音。
// 验证扬声器的 active 能被时间窗断言逐采样点求值（窗口里有提示音 ever 通过、没有时失败），以及每段声音的时长统计与 tone() 给的时长一致。
#include <Arduino.h>

const int SPEAKER_PIN = 5;

void setup() {
  delay(100);
  tone(SPEAKER_PIN, 2000, 80);
  delay(300);
  tone(SPEAKER_PIN, 1000, 500);
}

void loop() {}
