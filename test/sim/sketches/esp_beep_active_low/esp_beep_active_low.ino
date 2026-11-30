// 验证低有效有源蜂鸣器（灯模型 activeLow）在 ESP32-C3 上的计量：引脚顺序与真实项目固件一致——
// pinMode(OUTPUT) 先把引脚拉低（输出寄存器复位为 0，蜂鸣器短促导通一下），紧接着 digitalWrite(HIGH) 静音；
// 约 2.1 s 后报警开始，按“响 500 ms、停 1500 ms”拉低/拉高。开机那一下毛刺加上报警的第一次拉低不能被算成一个周期。
#define BUZZER_PIN 10
#define BEEP_ON_MS 500
#define BEEP_OFF_MS 1500
#define ALARM_AT_MS 2100

bool buzzerOn = false;
uint32_t lastBeepMs = 0;

void setup() {
  Serial.begin(115200);
  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(BUZZER_PIN, HIGH);  // 低电平触发：高电平静音
  lastBeepMs = millis();
}

void loop() {
  uint32_t now = millis();
  if (now < ALARM_AT_MS) return;
  if (!buzzerOn && (lastBeepMs < ALARM_AT_MS || now - lastBeepMs >= BEEP_OFF_MS)) {
    digitalWrite(BUZZER_PIN, LOW);
    if (lastBeepMs < ALARM_AT_MS) Serial.println("ALARM=1");
    buzzerOn = true;
    lastBeepMs = now;
  } else if (buzzerOn && now - lastBeepMs >= BEEP_ON_MS) {
    digitalWrite(BUZZER_PIN, HIGH);
    buzzerOn = false;
    lastBeepMs = now;
  }
}
