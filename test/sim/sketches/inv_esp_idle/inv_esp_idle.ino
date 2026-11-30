// 空闲不变量（esp-emu，HOST_CONTRACT §4.1 clock）：delay() 为主的固件，几乎全部时间在空闲任务里等中断（run_until 快进到唤醒或截止）。
// 每 7 ms 翻转 GPIO5、把 GPIO4 的按键镜像到 GPIO6，并打印 millis、esp_timer 微秒与按键电平（固件读到的时间精确到微秒）；
// 冷启动（RTC 计数为奇数）打印第 60 行后定时深睡 50 ms，唤醒后一直醒着；setup() 打印启动行（RTC 计数与唤醒原因）。
#include <Arduino.h>
#include "esp_sleep.h"
#include "esp_timer.h"

RTC_DATA_ATTR uint32_t rtcBoots = 0;
const int BUTTON = 4, TICK = 5, FOLLOW = 6;

void setup() {
  Serial.begin(115200);
  rtcBoots++;
  pinMode(BUTTON, INPUT_PULLUP);
  pinMode(TICK, OUTPUT);
  pinMode(FOLLOW, OUTPUT);
  Serial.printf("boot rtc=%lu cause=%d us=%lld\n", (unsigned long)rtcBoots, (int)esp_sleep_get_wakeup_cause(), (long long)esp_timer_get_time());
}

void loop() {
  static bool on = false;
  static uint32_t lines = 0;
  delay(7);
  on = !on;
  digitalWrite(TICK, on);
  const int pressed = digitalRead(BUTTON) == LOW;
  digitalWrite(FOLLOW, pressed);
  Serial.printf("t %lu us %lld key %d\n", (unsigned long)millis(), (long long)esp_timer_get_time(), pressed);
  if (++lines == 60 && rtcBoots % 2 == 1) {
    Serial.flush();
    esp_sleep_enable_timer_wakeup(50000);
    esp_deep_sleep_start();
  }
}
