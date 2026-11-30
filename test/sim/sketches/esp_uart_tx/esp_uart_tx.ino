// 验证 ESP32 族 Serial1 写出的字节按波特率到达设备：500 ms 时一次写 64 字节（9600 波特约 66.7 ms 才走完），设备在途中只收到一部分
void setup() {
  Serial1.begin(9600, SERIAL_8N1, 7, 6);
}

void loop() {
  static bool sent = false;
  if (sent || millis() < 500) return;
  sent = true;
  uint8_t frame[64];
  for (int i = 0; i < 64; i++) frame[i] = 'A' + (i % 26);
  Serial1.write(frame, sizeof frame);
}
