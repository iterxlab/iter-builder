// ===== INCLUDES =====
#include <Wire.h>
#include <U8g2lib.h>
#include <MAX30105.h>
#include <heartRate.h>
#include <math.h>

// ===== DEFINES =====
#define PIN_I2C_SCL 10
#define PIN_I2C_SDA 7
// 屏幕与 I2C 参数
#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
#define OLED_ADDRESS 0x3C
#define I2C_CLOCK_HZ 400000UL

// MAX30102 采样参数：100 Hz、不平均，便于逐拍检测
#define SENSOR_LED_BRIGHTNESS 0x3F
#define SENSOR_SAMPLE_AVERAGE 1
#define SENSOR_LED_MODE 2
#define SENSOR_SAMPLE_RATE 100
#define SENSOR_PULSE_WIDTH 411
#define SENSOR_ADC_RANGE 4096

#define NO_BEAT_TIMEOUT_MS 2500UL
#define UI_REFRESH_MS 200UL
#define BPM_MIN 30
#define BPM_MAX 220
#define BEAT_WINDOW 4

// ===== GLOBALS =====
U8G2_SSD1306_128X64_NONAME_F_HW_I2C display(U8G2_R0, U8X8_PIN_NONE, PIN_I2C_SCL, PIN_I2C_SDA);
MAX30105 sensor;

unsigned long lastBeatMs = 0;
unsigned long lastUiMs = 0;
float beatIntervals[BEAT_WINDOW];
uint8_t beatIndex = 0;
uint8_t beatStored = 0;
int shownBpm = -1;

// ===== DECLARATIONS =====
void renderHeartRate(int bpm);

// ===== SETUP =====
void setup() {
  Serial.begin(115200);

  // 先按实际接线初始化 I2C，再启动屏幕和传感器
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  Wire.setClock(I2C_CLOCK_HZ);

  display.begin();
  display.clearBuffer();
  display.sendBuffer();

  sensor.begin(Wire, I2C_SPEED_FAST);
  // 库内部可能重新初始化总线，这里再显式指定一次 I2C 引脚
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  sensor.setup(SENSOR_LED_BRIGHTNESS, SENSOR_SAMPLE_AVERAGE, SENSOR_LED_MODE,
               SENSOR_SAMPLE_RATE, SENSOR_PULSE_WIDTH, SENSOR_ADC_RANGE);

  for (uint8_t i = 0; i < BEAT_WINDOW; i++) {
    beatIntervals[i] = 0;
  }
  renderHeartRate(0);
  shownBpm = 0;
}

// ===== LOOP =====
void loop() {
  long ir = (long)sensor.getIR();

  if (checkForBeat(ir)) {
    unsigned long now = millis();
    unsigned long delta = now - lastBeatMs;
    lastBeatMs = now;
    if (delta >= 250UL && delta <= 2000UL) {
      beatIntervals[beatIndex] = (float)delta;
      beatIndex = (uint8_t)((beatIndex + 1) % BEAT_WINDOW);
      if (beatStored < BEAT_WINDOW) {
        beatStored++;
      }
    }
  }

  int bpm = 0;
  if (beatStored > 0 && (millis() - lastBeatMs) < NO_BEAT_TIMEOUT_MS) {
    float sum = 0;
    for (uint8_t i = 0; i < beatStored; i++) {
      sum += beatIntervals[i];
    }
    float avgMs = sum / (float)beatStored;
    if (avgMs > 0) {
      bpm = (int)lround(60000.0 / (double)avgMs);
      if (bpm < BPM_MIN || bpm > BPM_MAX) {
        bpm = 0;
      }
    }
  }

  if (millis() - lastUiMs >= UI_REFRESH_MS) {
    lastUiMs = millis();
    if (bpm != shownBpm) {
      renderHeartRate(bpm);
      shownBpm = bpm;
    }
  }

  // 与传感器 100 Hz 采样节拍对齐，避免重复读同一样本
  delay(10);
}

// ===== FUNCTIONS =====
void renderHeartRate(int bpm) {
  char value[8];
  if (bpm > 0) {
    snprintf(value, sizeof(value), "%d", bpm);
  } else {
    strcpy(value, "--");
  }

  display.clearBuffer();

  display.setFont(u8g2_font_6x10_tf);
  display.drawStr(4, 10, "HEART RATE");

  display.setFont(u8g2_font_logisoso32_tn);
  int valueWidth = display.getStrWidth(value);
  display.drawStr((SCREEN_WIDTH - valueWidth) / 2, 46, value);

  display.setFont(u8g2_font_6x10_tf);
  int unitWidth = display.getStrWidth("BPM");
  display.drawStr((SCREEN_WIDTH - unitWidth) / 2, 62, "BPM");

  display.sendBuffer();
}
