// attachInterrupt 两处：GPIO4 在全局构造函数里（调度器启动之前，PJRC Encoder 全局对象的写法），GPIO6 在 setup() 里。
// 双核（S3）上 IDF 经 IPC 注册中断，调度器启动前装不上，GPIO4 收不到中断——实物同样如此；单核（C3）两处都能挂上。
#include <Arduino.h>

static volatile uint32_t early = 0, late = 0;
static void IRAM_ATTR onEarly() { early++; }
static void IRAM_ATTR onLate() { late++; }
struct EarlyAttach {
  EarlyAttach() { pinMode(4, INPUT_PULLUP); attachInterrupt(4, onEarly, CHANGE); }
};
EarlyAttach earlyAttach;

void setup() {
  Serial.begin(115200);
  pinMode(6, INPUT_PULLUP);
  attachInterrupt(6, onLate, CHANGE);
  delay(300);
  Serial.printf("edges early=%u late=%u\n", (unsigned)early, (unsigned)late);
}

void loop() { delay(100); }
