// ===== INCLUDES =====
// 只用 Arduino 核心，无需额外库

// ===== DEFINES =====
#define PIN_BUZZER 1
#define PIN_SOIL 0
#define SAMPLE_INTERVAL_MS 2000UL      // 土壤采样周期
#define ALARM_THRESHOLD_PCT 30         // 低于该湿度判定缺水
#define CLEAR_THRESHOLD_PCT 35         // 回到该湿度以上解除提醒（回差）
#define DRY_ADC 2900                   // 干土/空气中的读数，首次使用可按实测改
#define WET_ADC 1300                   // 浸水时的读数，首次使用可按实测改
#define BEEP_ON_MS 500UL               // 每声时长
#define BEEP_GAP_MS 250UL              // 两声之间的间隔
#define BEEP_BURST_INTERVAL_MS 30000UL // 缺水时每 30 秒提醒一轮
#define BEEPS_PER_BURST 3              // 每轮响几声

// ===== GLOBALS =====
bool alarmActive = false;              // 当前是否处于缺水提醒状态
bool buzzerOn = false;                 // 蜂鸣器当前是否在响
uint8_t beepsLeft = 0;                 // 本轮还剩几声
unsigned long lastSampleMs = 0;        // 上次采样时刻
unsigned long nextBeepActionMs = 0;    // 下一次开/关蜂鸣器的时刻
unsigned long lastBurstStartMs = 0;    // 本轮提醒开始时刻
int lastMoisturePct = -1;              // 上次打印的湿度

// ===== DECLARATIONS =====
int readMoisturePct();
void setBuzzer(bool on);
void startBurst(unsigned long now);
void updateBuzzer(unsigned long now);

// ===== SETUP =====
void setup() {
  // 低电平触发，先把引脚拉高再设成输出，避免上电瞬间误响
  digitalWrite(PIN_BUZZER, HIGH);
  pinMode(PIN_BUZZER, OUTPUT);
  Serial.begin(115200);
  delay(200);
  lastSampleMs = millis();
  Serial.println("盆栽土壤湿度监测器已启动");
}

// ===== LOOP =====
void loop() {
  unsigned long now = millis();

  if (now - lastSampleMs >= SAMPLE_INTERVAL_MS) {
    lastSampleMs = now;
    int pct = readMoisturePct();
    bool wasAlarm = alarmActive;

    if (!alarmActive && pct < ALARM_THRESHOLD_PCT) {
      alarmActive = true;
    } else if (alarmActive && pct >= CLEAR_THRESHOLD_PCT) {
      alarmActive = false;
    }

    if (alarmActive && !wasAlarm) {
      // 刚判断缺水，立即开始第一轮提醒
      lastBurstStartMs = now - BEEP_BURST_INTERVAL_MS;
    }
    if (!alarmActive) {
      beepsLeft = 0;
    }
    if (pct != lastMoisturePct) {
      lastMoisturePct = pct;
      Serial.print("土壤湿度 ");
      Serial.print(pct);
      Serial.println("%");
    }
  }

  updateBuzzer(now);
}

// ===== FUNCTIONS =====
// 读 8 次取平均，把模拟读数换算成 0–100% 的相对湿度
int readMoisturePct() {
  long sum = 0;
  for (int i = 0; i < 8; i++) {
    sum += analogRead(PIN_SOIL);
    delay(2);
  }
  int raw = (int)(sum / 8);
  long pct = (long)(DRY_ADC - raw) * 100L / (long)(DRY_ADC - WET_ADC);
  if (pct < 0) pct = 0;
  if (pct > 100) pct = 100;
  return (int)pct;
}

// 蜂鸣器是低电平触发
void setBuzzer(bool on) {
  digitalWrite(PIN_BUZZER, on ? LOW : HIGH);
}

// 开始一轮“响 3 声”
void startBurst(unsigned long now) {
  lastBurstStartMs = now;
  beepsLeft = BEEPS_PER_BURST - 1;
  setBuzzer(true);
  buzzerOn = true;
  nextBeepActionMs = now + BEEP_ON_MS;
}

// 缺水时按节奏鸣响，湿度恢复后立即停
void updateBuzzer(unsigned long now) {
  if (!alarmActive) {
    beepsLeft = 0;
    if (buzzerOn) {
      setBuzzer(false);
      buzzerOn = false;
    }
    return;
  }

  if (!buzzerOn && beepsLeft == 0 &&
      now - lastBurstStartMs >= BEEP_BURST_INTERVAL_MS) {
    startBurst(now);
    return;
  }

  if (now < nextBeepActionMs) {
    return;
  }

  if (buzzerOn) {
    setBuzzer(false);
    buzzerOn = false;
    nextBeepActionMs = now + BEEP_GAP_MS;
  } else if (beepsLeft > 0) {
    beepsLeft--;
    setBuzzer(true);
    buzzerOn = true;
    nextBeepActionMs = now + BEEP_ON_MS;
  }
}
