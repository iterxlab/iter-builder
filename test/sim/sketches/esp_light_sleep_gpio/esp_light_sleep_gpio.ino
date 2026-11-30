// ESP32-C3：浅睡配 GPIO 唤醒（GPIO3 低电平，按键接地）+ 5 s 定时。真机上按键那一刻醒；esp-emu 1.2.0 只认定时唤醒（GPIO 唤醒没有建模），
// 所以仿真如实停在入睡时刻（stoppedBy light-sleep-unsupported），不会把“睡满 5 s”当结果交出去。
#include <Arduino.h>
#include "driver/gpio.h"
#include "esp_sleep.h"

void setup() {
  Serial.begin(115200);
  pinMode(3, INPUT_PULLUP);
  gpio_wakeup_enable(GPIO_NUM_3, GPIO_INTR_LOW_LEVEL);
  esp_sleep_enable_gpio_wakeup();
  esp_sleep_enable_timer_wakeup(5ULL * 1000000ULL);
  Serial.println("sleeping");
  Serial.flush();
  esp_light_sleep_start();
  Serial.printf("after cause=%d\n", (int)esp_sleep_get_wakeup_cause());
}

void loop() { delay(100); }
