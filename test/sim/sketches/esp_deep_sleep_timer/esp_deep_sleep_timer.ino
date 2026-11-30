// ESP32-C3 / S3：低功耗定时测量的最小形态。setup() 里 RTC_DATA_ATTR 计数器 +1、打一行串口、定时 30 分钟后深度睡眠，loop() 永远跑不到。
// 仿真里深睡期间 CPU 不执行，虚拟时钟按事件快进到唤醒时刻；唤醒等价于复位：计数器保留（RTC 内存），普通全局变量从头来过，唤醒原因是定时器，复位原因是深睡。
#include <Arduino.h>
#include "esp_sleep.h"

RTC_DATA_ATTR uint32_t wakes = 0;
uint32_t ramRuns = 0;

void setup() {
  Serial.begin(115200);
  wakes++; ramRuns++;
  Serial.printf("wake n=%lu ram=%lu cause=%d reset=%d ms=%lu\n", (unsigned long)wakes, (unsigned long)ramRuns, (int)esp_sleep_get_wakeup_cause(), (int)esp_reset_reason(), millis());
  esp_sleep_enable_timer_wakeup(30ULL * 60ULL * 1000000ULL);
  Serial.flush();
  esp_deep_sleep_start();
}

void loop() {}
