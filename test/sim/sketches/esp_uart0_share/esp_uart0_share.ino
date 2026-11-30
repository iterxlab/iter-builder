// 两个核同时用 UART0：核 0 的任务连续读引脚（每次一个主机往返：G 帧 + 回复），核 1 的 loop 同时不停打印同一行（Serial 驱动写 FIFO，驱动中断在核 1）。
// 协议帧与用户字节共用一个发送 FIFO、回复与驱动的接收中断共用一个接收 FIFO：任何一边不互斥，帧里就会落进用户字节、回复就会被驱动读走（这次读超时）。
#include <Arduino.h>

static const int PIN = 4;
static const int READS = 1500;
static const uint32_t SLOW_US = 1000000;  // 替身等回复的超时是 5 s；一次往返超过 1 s 只可能是回复丢了
static volatile bool done = false;
static volatile int bad = 0, slow = 0;
static volatile uint32_t slowest = 0;

static void reader(void *) {
  for (int i = 0; i < READS; i++) {
    uint32_t t0 = micros();
    int v = digitalRead(PIN);
    uint32_t us = micros() - t0;
    if (v != HIGH) bad++;
    if (us > SLOW_US) slow++;
    if (us > slowest) slowest = us;
  }
  done = true;
  vTaskDelete(nullptr);
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN, INPUT_PULLUP);
  xTaskCreatePinnedToCore(reader, "reader", 4096, nullptr, 1, nullptr, 0);
}

void loop() {
  static bool reported = false;
  if (!done) { Serial.println("0123456789abcdefghijklmnopqrstuvwxyz"); return; }
  if (!reported) { reported = true; Serial.printf("reads=%d bad=%d slow=%d slowest=%u\n", READS, bad, slow, (unsigned)slowest); }
  delay(100);
}
