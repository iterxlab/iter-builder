// 关着中断原地转（单核 C3）：中断看门狗超时 panic（IDF 的伪异常，panic_info_t.addr 不填），替身报的 PC 应落在 spinWithInterruptsOff 里。
#include <Arduino.h>

void __attribute__((noinline)) spinWithInterruptsOff() {
  portDISABLE_INTERRUPTS();
  for (;;) { __asm__ __volatile__("nop"); }
}

void setup() {
  Serial.begin(115200);
  Serial.println("spin");
  spinWithInterruptsOff();
}

void loop() {}
