// ESP32-C3：按键（GPIO2 高电平）把芯片从深睡叫醒（深睡 GPIO 唤醒由主机接管），醒来那次启动先报唤醒原因，再关掉 GPIO 唤醒、定时 1 s 浅睡一次。
// 浅睡返回后 esp_sleep_get_wakeup_cause() 是这次浅睡的定时器，不再是深睡的 GPIO；esp_reset_reason() 仍是深睡复位（浅睡不复位）。
#include <Arduino.h>
#include "esp_sleep.h"

RTC_DATA_ATTR uint32_t boots = 0;

void setup() {
  Serial.begin(115200);
  boots++;
  Serial.printf("boot n=%lu cause=%d reset=%d\n", (unsigned long)boots, (int)esp_sleep_get_wakeup_cause(), (int)esp_reset_reason());
  if (boots == 1) {
    esp_deep_sleep_enable_gpio_wakeup(BIT(2), ESP_GPIO_WAKEUP_GPIO_HIGH);
    Serial.flush();
    esp_deep_sleep_start();
  }
  esp_sleep_disable_wakeup_source(ESP_SLEEP_WAKEUP_GPIO);
  esp_sleep_enable_timer_wakeup(1000000ULL);
  Serial.flush();
  esp_err_t r = esp_light_sleep_start();
  Serial.printf("light ret=%d cause=%d reset=%d\n", (int)r, (int)esp_sleep_get_wakeup_cause(), (int)esp_reset_reason());
}

void loop() { delay(100); }
