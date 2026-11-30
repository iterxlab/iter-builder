// ESP32-C3 / S3：深睡的引脚唤醒与引脚保持。GPIO5 输出高并保持（C3 的数字脚另需 gpio_deep_sleep_hold_en，S3 的 GPIO5 是 RTC 脚、gpio_hold_en 即可），
// GPIO6 输出高但不保持（深睡中高阻）。唤醒源：60 s 定时 + 一只按键——C3 用深睡 GPIO 唤醒（GPIO2 高电平），S3 用 ext0（GPIO4 低电平）。
// 每次启动打印唤醒原因与唤醒脚的状态位图；第二次启动就是被按键唤醒的那一次。
#include <Arduino.h>
#include "driver/gpio.h"
#include "esp_sleep.h"

RTC_DATA_ATTR uint32_t boots = 0;

void setup() {
  Serial.begin(115200);
  boots++;
  int cause = (int)esp_sleep_get_wakeup_cause();
#if CONFIG_IDF_TARGET_ESP32C3
  unsigned long status = (unsigned long)esp_sleep_get_gpio_wakeup_status();
#else
  unsigned long status = (unsigned long)esp_sleep_get_ext1_wakeup_status();
#endif
  Serial.printf("boot n=%lu cause=%d status=0x%lx reset=%d\n", (unsigned long)boots, cause, status, (int)esp_reset_reason());
  if (boots > 1) return;
  pinMode(5, OUTPUT); digitalWrite(5, HIGH);
  pinMode(6, OUTPUT); digitalWrite(6, HIGH);
  gpio_hold_en(GPIO_NUM_5);
#if CONFIG_IDF_TARGET_ESP32C3
  gpio_deep_sleep_hold_en();
  esp_deep_sleep_enable_gpio_wakeup(BIT(2), ESP_GPIO_WAKEUP_GPIO_HIGH);
#else
  esp_sleep_enable_ext0_wakeup(GPIO_NUM_4, 0);
#endif
  esp_sleep_enable_timer_wakeup(60ULL * 1000000ULL);
  Serial.flush();
  esp_deep_sleep_start();
}

void loop() { delay(100); }
