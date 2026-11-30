// 节拍唤醒附近的截止（esp-emu，HOST_CONTRACT §4.1 clock）：固件几乎一直在空闲任务里等中断，只有 FreeRTOS 节拍叫醒 CPU。
// setup() 用一次节拍钩子记下节拍中断时的 esp_timer 微秒并打印（"tick <us>"），测试据此把输入截止排在节拍前后几微秒的一串相位上。
#include <Arduino.h>
#include "esp_freertos_hooks.h"
#include "esp_timer.h"

static volatile int64_t tickUs = 0;
static void onTick() { if (!tickUs) tickUs = esp_timer_get_time(); }

void setup() {
  Serial.begin(115200);
  pinMode(4, INPUT);
  esp_register_freertos_tick_hook_for_cpu(onTick, 0);
  while (!tickUs) {}
  esp_deregister_freertos_tick_hook_for_cpu(onTick, 0);
  Serial.printf("tick %lld\n", (long long)tickUs);
}

void loop() { delay(1000); }
