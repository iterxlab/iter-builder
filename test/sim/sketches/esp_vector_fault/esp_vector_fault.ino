// ESP32-C3：把陷阱向量（mtvec）指向没有映射的地址，再写空指针。CPU 进不了任何异常处理函数（固件自己的 panic 处理也到不了），esp-emu 停机（faulted）。
#include <Arduino.h>

volatile uint32_t *volatile target = nullptr;

void setup() {
  Serial.begin(115200);
  Serial.println("before vector fault");
  delay(10);
  asm volatile("csrw mtvec, %0" :: "r"(0x10));
  *target = 1;
}

void loop() { delay(100); }
