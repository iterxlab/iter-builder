// 验证 ESP32 族 Serial1 的发送时序：9600 波特、默认没有发送环形缓冲（只有 128 字节硬件 FIFO）。
// 64 字节装得进 FIFO，write() 立即返回；再写 200 字节，write() 等到线上未发完的不超过 128 字节才返回；flush() 等到最后一个停止位
void setup() {
  Serial.begin(115200);
  Serial1.begin(9600, SERIAL_8N1, 7, 6);
  uint8_t frame[200];
  for (int i = 0; i < 200; i++) frame[i] = 'a' + (i % 26);
  unsigned long t0 = micros();
  Serial1.write(frame, 64);
  unsigned long small = micros() - t0;
  Serial1.write(frame, 200);
  unsigned long big = micros() - t0;
  Serial1.flush();
  unsigned long flushed = micros() - t0;
  Serial.printf("small=%lu big=%lu flushed=%lu\n", small, big, flushed);
}

void loop() {}
