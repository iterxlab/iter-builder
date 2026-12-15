/**
 * [INPUT]: Arduino-ESP32 核心 LEDC 接口。不依赖第三方舵机库。
 * [OUTPUT]: GPIO7 与 GPIO15 分别输出约 1000 和 1500 微秒，保持 500 毫秒后互换。
 * [POS]: ESP32-S3 仿真固件。两路共用相同频率和分辨率，分别写入脉宽。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
constexpr uint8_t leftPin = 7, rightPin = 15;
constexpr uint32_t shortDuty = 819, longDuty = 1229; // 14 位计数，周期 20000 微秒

void setup() {
  if (!ledcAttach(leftPin, 50, 14) || !ledcAttach(rightPin, 50, 14)) return;
  ledcWrite(leftPin, shortDuty);
  ledcWrite(rightPin, longDuty);
  delay(500);
  ledcWrite(leftPin, longDuty);
  ledcWrite(rightPin, shortDuty);
}

void loop() { delay(20); }
