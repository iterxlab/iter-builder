// 真实基准（盆栽缺水提醒，ESP32-C3）的固件原样：每 30 分钟给土壤探头通电测一次，偏干就让低电平触发的蜂鸣器响 3 声，测完 gpio_hold_en 两只输出脚后深度睡眠。
// 改动前这段固件在 esp-emu 里约 1.4 s 就崩溃重启（RTC_CNTL 没有睡眠状态机，中断看门狗超时），桌面端把崩溃后的重启读成了通过证据。
// C3 的 GPIO6/7 是数字脚，只调 gpio_hold_en、没调 gpio_deep_sleep_hold_en 时深睡中不保持（IDF gpio.h 的说明）。
// ===== INCLUDES =====
#include <Arduino.h>
#include "driver/gpio.h"
#include "esp_sleep.h"

// ===== DEFINES =====
#define BUZZER_PIN 6
#define SOIL_ADC_PIN 5
#define SEN_PWR_PIN 7
// 探头在 3.3V 供电下的输出电压标定值：越干电压越高。串口会打印实测值，可据实际探头微调。
static const uint32_t SOIL_DRY_MV = 1900;   // 接近空气干燥时的探头输出
static const uint32_t SOIL_WET_MV = 800;    // 浇透时的探头输出
static const uint8_t DRY_THRESHOLD_PERCENT = 30;  // 湿度指数低于此值判定缺水

static const uint16_t SENSOR_SETTLE_MS = 200;     // 探头供电稳定时间
static const uint8_t SENSOR_SAMPLES = 16;         // 平均值采样次数
static const uint16_t SAMPLE_GAP_MS = 5;

static const uint16_t BEEP_ON_MS = 300;
static const uint16_t BEEP_OFF_MS = 300;
static const uint8_t BEEP_REPEAT = 3;

static const uint64_t SLEEP_SECONDS = 30ULL * 60ULL;  // 每 30 分钟测一次

// ===== GLOBALS =====
uint32_t gSoilMillivolts = 0;
uint32_t gMoisturePercent = 0;

// ===== DECLARATIONS =====
uint32_t readSoilMillivolts();
uint32_t moisturePercentFrom(uint32_t millivolts);
void beepAlarm();
void enterDeepSleep();

// ===== SETUP =====
void setup() {
  // 蜂鸣器低电平触发，先拉高保持静音
  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(BUZZER_PIN, HIGH);

  // 探头平时断电，测量时才上电，省电池
  pinMode(SEN_PWR_PIN, OUTPUT);
  digitalWrite(SEN_PWR_PIN, LOW);

  Serial.begin(115200);
  delay(200);

  gSoilMillivolts = readSoilMillivolts();
  gMoisturePercent = moisturePercentFrom(gSoilMillivolts);
  Serial.printf("探头 %lu mV，湿度指数 %lu%%\n",
                (unsigned long)gSoilMillivolts,
                (unsigned long)gMoisturePercent);

  if (gMoisturePercent < DRY_THRESHOLD_PERCENT) {
    Serial.println("土壤偏干，蜂鸣提醒");
    beepAlarm();
  } else {
    Serial.println("土壤湿度正常");
  }

  enterDeepSleep();
}

// ===== LOOP =====
void loop() {
  // 正常流程在 setup 末尾进入深度睡眠，不会运行到这里
  delay(1000);
}

// ===== FUNCTIONS =====
uint32_t readSoilMillivolts() {
  digitalWrite(SEN_PWR_PIN, HIGH);
  delay(SENSOR_SETTLE_MS);

  uint32_t sum = 0;
  for (uint8_t i = 0; i < SENSOR_SAMPLES; i++) {
    sum += analogReadMilliVolts(SOIL_ADC_PIN);
    delay(SAMPLE_GAP_MS);
  }

  digitalWrite(SEN_PWR_PIN, LOW);
  return sum / SENSOR_SAMPLES;
}

uint32_t moisturePercentFrom(uint32_t millivolts) {
  if (millivolts >= SOIL_DRY_MV) {
    return 0;
  }
  if (millivolts <= SOIL_WET_MV) {
    return 100;
  }
  return (uint32_t)((SOIL_DRY_MV - millivolts) * 100UL / (SOIL_DRY_MV - SOIL_WET_MV));
}

void beepAlarm() {
  for (uint8_t i = 0; i < BEEP_REPEAT; i++) {
    digitalWrite(BUZZER_PIN, LOW);   // 低电平鸣响
    delay(BEEP_ON_MS);
    digitalWrite(BUZZER_PIN, HIGH);
    delay(BEEP_OFF_MS);
  }
}

void enterDeepSleep() {
  // 休眠期间锁住输出电平：蜂鸣器静音、探头断电
  digitalWrite(BUZZER_PIN, HIGH);
  digitalWrite(SEN_PWR_PIN, LOW);
  gpio_hold_en((gpio_num_t)BUZZER_PIN);
  gpio_hold_en((gpio_num_t)SEN_PWR_PIN);

  esp_sleep_enable_timer_wakeup(SLEEP_SECONDS * 1000000ULL);
  Serial.flush();
  esp_deep_sleep_start();
}
