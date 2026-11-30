// 电源与时钟不变量（ESP32 族，esp-emu）：Preferences 里的计数数每一次启动（Flash，跨断电与深睡保留），RTC_DATA_ATTR 计数在断电时清零、深睡唤醒时保留；
// 每到 millis() 的 20 ms 整数倍翻转 GPIO6 并打印 millis 与 esp_timer；冷启动（RTC 计数为奇数）后第 5 行定时深睡 150 ms，唤醒后（偶数）一直醒着
#include <Arduino.h>
#include <Preferences.h>
#include "esp_sleep.h"
#include "esp_timer.h"

RTC_DATA_ATTR uint32_t rtcBoots = 0;
const int TICK = 6;

void setup() {
  Serial.begin(115200);
  rtcBoots++;
  Preferences prefs;
  prefs.begin("inv", false);
  uint32_t n = prefs.getUInt("n", 0) + 1;
  prefs.putUInt("n", n);
  prefs.end();
  Serial.printf("boot flash=%lu rtc=%lu cause=%d ms=%lu\n", (unsigned long)n, (unsigned long)rtcBoots, (int)esp_sleep_get_wakeup_cause(), millis());
  pinMode(TICK, OUTPUT);
  digitalWrite(TICK, LOW);
}

void loop() {
  static uint32_t next = 0;
  static uint32_t lines = 0;
  if (!next) next = (millis() / 20 + 1) * 20;
  uint32_t now = millis();
  if (now < next) return;
  digitalWrite(TICK, (next / 20) & 1);
  Serial.printf("t %lu us %lld\n", (unsigned long)now, (long long)esp_timer_get_time());
  next += 20;
  lines++;
  if (lines == 5 && rtcBoots % 2 == 1) {
    Serial.flush();
    esp_sleep_enable_timer_wakeup(150000);
    esp_deep_sleep_start();
  }
}
