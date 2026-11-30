// ESP32-C3 浅睡的最小形态（Arduino 风格）：setup() 里 GPIO4 输出高、配 30 s 定时唤醒，loop() 每圈 esp_light_sleep_start() 一次，第 5 圈改睡 30 分钟。
// 浅睡不复位：返回 ESP_OK 后接着执行，RAM（loops）与 GPIO 输出保持，唤醒原因是定时器，复位原因一直是上电；esp_timer / millis() 跨睡眠连续（IDF 按 RTC 补偿）。
#include <Arduino.h>
#include "esp_sleep.h"
#include "esp_timer.h"

uint32_t loops = 0;

void setup() {
  Serial.begin(115200);
  pinMode(4, OUTPUT); digitalWrite(4, HIGH);
  esp_sleep_enable_timer_wakeup(30ULL * 1000000ULL);
}

void loop() {
  loops++;
  if (loops == 5) esp_sleep_enable_timer_wakeup(30ULL * 60ULL * 1000000ULL);
  int64_t t0 = esp_timer_get_time(); unsigned long m0 = millis();
  Serial.flush();
  esp_err_t r = esp_light_sleep_start();
  int64_t t1 = esp_timer_get_time(); unsigned long m1 = millis();
  Serial.printf("light n=%lu ret=%d cause=%d dt_us=%lld dms=%lu reset=%d\n", (unsigned long)loops, (int)r, (int)esp_sleep_get_wakeup_cause(), (long long)(t1 - t0), m1 - m0, (int)esp_reset_reason());
}
