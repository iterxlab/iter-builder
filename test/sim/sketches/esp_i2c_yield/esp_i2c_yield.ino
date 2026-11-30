// ESP32 族 I2C 事务占线期间让出 CPU（替身 holdUntil）：线上时长不变（400 kHz 写 32 字节 = 748 us），占线期间同核的低优先级任务得到运行；
// 关着中断时不能让出（阻塞会原地挂死）：事务照常完成、时长不变、别的任务不运行；
// 有两路 I2C 的芯片上两条总线同时有事务：先到的任务睡，后到的原地等，都不短于自己的线上时长。
// 优先级：本任务 3、计数任务 2（高于空闲任务，本任务一让出就轮到它，不看时间片）、另一条总线的任务 4（一放行就抢占）。
#include <Wire.h>

static volatile uint32_t spins = 0;
static void spinner(void *) { for (;;) spins = spins + 1; }

static uint32_t timedWrite(TwoWire &bus, uint8_t *status) {
  uint32_t t0 = micros();
  bus.beginTransmission(0x3C);
  for (uint8_t i = 0; i < 32; i++) bus.write(i == 0 ? 0x40 : 0x00);
  *status = bus.endTransmission();
  return micros() - t0;
}

#if SOC_HP_I2C_NUM > 1
static SemaphoreHandle_t otherGo, otherDone;
static uint32_t otherUs;
static uint8_t otherStatus;
static void otherBus(void *) {
  xSemaphoreTake(otherGo, portMAX_DELAY);
  otherUs = timedWrite(Wire1, &otherStatus);
  xSemaphoreGive(otherDone);
  vTaskDelete(nullptr);
}
#endif

void setup() {
  Serial.begin(115200);
  Wire.begin(8, 9);
  Wire.setClock(400000);
  vTaskPrioritySet(nullptr, 3);
  TaskHandle_t spinTask = nullptr;
  xTaskCreatePinnedToCore(spinner, "spin", 2048, nullptr, 2, &spinTask, xPortGetCoreID());
  delay(50);
  uint8_t st = 0;

  uint32_t before = spins;
  uint32_t us = timedWrite(Wire, &st);
  uint32_t ran = spins - before;
  Serial.printf("yield us=%lu st=%u ran=%lu\n", (unsigned long)us, st, (unsigned long)ran);

  noInterrupts();
  before = spins;
  us = timedWrite(Wire, &st);
  ran = spins - before;
  interrupts();
  Serial.printf("masked us=%lu st=%u ran=%lu\n", (unsigned long)us, st, (unsigned long)ran);

#if SOC_HP_I2C_NUM > 1
  Wire1.begin(10, 11);
  Wire1.setClock(400000);
  otherGo = xSemaphoreCreateBinary();
  otherDone = xSemaphoreCreateBinary();
  xTaskCreatePinnedToCore(otherBus, "other", 4096, nullptr, 4, nullptr, xPortGetCoreID());
  xSemaphoreGive(otherGo);
  us = timedWrite(Wire, &st);
  xSemaphoreTake(otherDone, portMAX_DELAY);
  Serial.printf("both us=%lu st=%u other=%lu ost=%u\n", (unsigned long)us, st, (unsigned long)otherUs, otherStatus);
#endif

  vTaskDelete(spinTask);
  Serial.println("done");
}

void loop() { delay(1000); }
