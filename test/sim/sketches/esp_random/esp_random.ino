// ESP32 族仿真里的硬件随机数由一个种子决定（替身接管 esp_random / esp_fill_random）。每一行是一种取法：
//   ctor       全局构造函数里取（调度器启动前、setup() 取到本次启动的种子之前，走替身的上电默认序列）
//   hw         setup() 第一件事连取 4 个 esp_random()
//   fill       esp_fill_random()，长度不是 4 的倍数
//   arduino    未设种子的 random()（arduino-esp32 此时走 esp_random）
//   seeded-adc randomSeed(analogRead(未接脚)) 之后的 random()：经典 ESP32（QEMU，替身回 0）上 randomSeed(0) 不生效、仍走 esp_random；
//              esp-emu 芯片上核心读模拟器焊盘、浮空读 2048，randomSeed(2048) 生效，之后是 newlib 的序列
//   isr        硬件定时器中断里取 esp_random()（ctx=1 表示确实在中断上下文）
//   task0/1    两个任务同时取（多核芯片上各占一个核，单核芯片上轮转）：两边合起来必须恰好是序列里接下来的那些数，一个不重、一个不漏
//   micros     以上全部做完时的固件时间（周期时钟的引擎上同样可复现）
#include <Arduino.h>
#include <esp_random.h>

struct EarlyDraw {
  uint32_t a, b;
  EarlyDraw() { a = esp_random(); b = esp_random(); }
};
static EarlyDraw early;

static const uint8_t ISR_DRAWS = 4;
static volatile uint32_t isrValues[ISR_DRAWS];
static volatile uint8_t isrCount = 0;
static volatile uint8_t isrContext = 1;
static void ARDUINO_ISR_ATTR onTimer() {
  if (isrCount >= ISR_DRAWS) return;
  if (!xPortInIsrContext()) isrContext = 0;
  isrValues[isrCount] = esp_random();
  isrCount = isrCount + 1;
}

static const uint8_t TASK_DRAWS = 32;
struct Drawer { uint32_t values[TASK_DRAWS]; int core; SemaphoreHandle_t done; volatile bool ready; };
static Drawer drawers[2];
static volatile bool drawersGo = false;
static void drawTask(void *arg) {
  Drawer *d = static_cast<Drawer *>(arg);
  d->core = xPortGetCoreID();
  d->ready = true;
  while (!drawersGo) taskYIELD();
  for (uint8_t i = 0; i < TASK_DRAWS; i++) d->values[i] = esp_random();
  xSemaphoreGive(d->done);
  vTaskDelete(nullptr);
}

static void hex32(const char *label, const uint32_t *values, size_t n) {
  Serial.print(label);
  for (size_t i = 0; i < n; i++) Serial.printf(" %08lx", (unsigned long)values[i]);
  Serial.println();
}

void setup() {
  uint32_t first[4];
  for (uint32_t &v : first) v = esp_random();
  Serial.begin(115200);
  const uint32_t ctor[2] = {early.a, early.b};
  hex32("ctor", ctor, 2);
  hex32("hw", first, 4);

  uint8_t bytes[11];
  esp_fill_random(bytes, sizeof(bytes));
  Serial.print("fill ");
  for (uint8_t b : bytes) Serial.printf("%02x", b);
  Serial.println();

  Serial.print("arduino");
  for (int i = 0; i < 4; i++) Serial.printf(" %ld", random(1000000));
  Serial.println();

  int adc = analogRead(2);
  randomSeed(adc);
  Serial.printf("seeded-adc adc=%d", adc);
  for (int i = 0; i < 3; i++) Serial.printf(" %ld", random(1000000));
  Serial.println();

  hw_timer_t *timer = timerBegin(1000000);
  timerAttachInterrupt(timer, onTimer);
  timerAlarm(timer, 500, true, 0);
  uint32_t waitFrom = millis();
  while (isrCount < ISR_DRAWS && millis() - waitFrom < 200) delay(1);
  timerEnd(timer);
  uint32_t fromIsr[ISR_DRAWS];
  for (uint8_t i = 0; i < ISR_DRAWS; i++) fromIsr[i] = isrValues[i];
  Serial.printf("isr n=%u ctx=%u", isrCount, isrContext);
  hex32("", fromIsr, ISR_DRAWS);

  for (int i = 0; i < 2; i++) {
    drawers[i].done = xSemaphoreCreateBinary();
    xTaskCreatePinnedToCore(drawTask, "draw", 4096, &drawers[i], uxTaskPriorityGet(nullptr), nullptr, i % portNUM_PROCESSORS);
  }
  while (!drawers[0].ready || !drawers[1].ready) delay(1);
  drawersGo = true;
  for (Drawer &d : drawers) xSemaphoreTake(d.done, portMAX_DELAY);
  for (int i = 0; i < 2; i++) {
    Serial.printf("task%d core=%d", i, drawers[i].core);
    hex32("", drawers[i].values, TASK_DRAWS);
  }

  Serial.printf("micros %lu\n", (unsigned long)micros());
  Serial.println("done");
}

void loop() { delay(1000); }
