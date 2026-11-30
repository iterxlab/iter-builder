static const int benchEdit = 0;
// ===== INCLUDES =====
#include <Wire.h>

// ===== DEFINES =====
#define PIN_BUTTON 1
#define PIN_I2C_SCL 6
#define PIN_I2C_SDA 5
// 引脚宏 PIN_I2C_SDA、PIN_I2C_SCL、PIN_BUTTON 由 design/constraints.json 求解并在项目事务中写入。
#define OLED_ADDR 0x3C
#define MAX30102_ADDR 0x57

// ===== GLOBALS =====
const uint8_t OLED_FONT5X7[] PROGMEM = {
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x5F, 0x00, 0x00, 0x00, 0x07, 0x00, 0x07, 0x00, 0x14, 0x7F, 0x14, 0x7F, 0x14,
  0x24, 0x2A, 0x7F, 0x2A, 0x12, 0x23, 0x13, 0x08, 0x64, 0x62, 0x36, 0x49, 0x56, 0x20, 0x50, 0x00, 0x08, 0x07, 0x03, 0x00,
  0x00, 0x1C, 0x22, 0x41, 0x00, 0x00, 0x41, 0x22, 0x1C, 0x00, 0x2A, 0x1C, 0x7F, 0x1C, 0x2A, 0x08, 0x08, 0x3E, 0x08, 0x08,
  0x00, 0x80, 0x70, 0x30, 0x00, 0x08, 0x08, 0x08, 0x08, 0x08, 0x00, 0x00, 0x60, 0x60, 0x00, 0x20, 0x10, 0x08, 0x04, 0x02,
  0x3E, 0x51, 0x49, 0x45, 0x3E, 0x00, 0x42, 0x7F, 0x40, 0x00, 0x72, 0x49, 0x49, 0x49, 0x46, 0x21, 0x41, 0x49, 0x4D, 0x33,
  0x18, 0x14, 0x12, 0x7F, 0x10, 0x27, 0x45, 0x45, 0x45, 0x39, 0x3C, 0x4A, 0x49, 0x49, 0x31, 0x41, 0x21, 0x11, 0x09, 0x07,
  0x36, 0x49, 0x49, 0x49, 0x36, 0x46, 0x49, 0x49, 0x29, 0x1E, 0x00, 0x00, 0x14, 0x00, 0x00, 0x00, 0x40, 0x34, 0x00, 0x00,
  0x00, 0x08, 0x14, 0x22, 0x41, 0x14, 0x14, 0x14, 0x14, 0x14, 0x00, 0x41, 0x22, 0x14, 0x08, 0x02, 0x01, 0x59, 0x09, 0x06,
  0x3E, 0x41, 0x5D, 0x59, 0x4E, 0x7C, 0x12, 0x11, 0x12, 0x7C, 0x7F, 0x49, 0x49, 0x49, 0x36, 0x3E, 0x41, 0x41, 0x41, 0x22,
  0x7F, 0x41, 0x41, 0x41, 0x3E, 0x7F, 0x49, 0x49, 0x49, 0x41, 0x7F, 0x09, 0x09, 0x09, 0x01, 0x3E, 0x41, 0x41, 0x51, 0x73,
  0x7F, 0x08, 0x08, 0x08, 0x7F, 0x00, 0x41, 0x7F, 0x41, 0x00, 0x20, 0x40, 0x41, 0x3F, 0x01, 0x7F, 0x08, 0x14, 0x22, 0x41,
  0x7F, 0x40, 0x40, 0x40, 0x40, 0x7F, 0x02, 0x1C, 0x02, 0x7F, 0x7F, 0x04, 0x08, 0x10, 0x7F, 0x3E, 0x41, 0x41, 0x41, 0x3E,
  0x7F, 0x09, 0x09, 0x09, 0x06, 0x3E, 0x41, 0x51, 0x21, 0x5E, 0x7F, 0x09, 0x19, 0x29, 0x46, 0x26, 0x49, 0x49, 0x49, 0x32,
  0x03, 0x01, 0x7F, 0x01, 0x03, 0x3F, 0x40, 0x40, 0x40, 0x3F, 0x1F, 0x20, 0x40, 0x20, 0x1F, 0x3F, 0x40, 0x38, 0x40, 0x3F,
  0x63, 0x14, 0x08, 0x14, 0x63, 0x03, 0x04, 0x78, 0x04, 0x03, 0x61, 0x59, 0x49, 0x4D, 0x43, 0x00, 0x7F, 0x41, 0x41, 0x41,
  0x02, 0x04, 0x08, 0x10, 0x20, 0x00, 0x41, 0x41, 0x41, 0x7F, 0x04, 0x02, 0x01, 0x02, 0x04, 0x40, 0x40, 0x40, 0x40, 0x40,
  0x00, 0x03, 0x07, 0x08, 0x00, 0x20, 0x54, 0x54, 0x78, 0x40, 0x7F, 0x28, 0x44, 0x44, 0x38, 0x38, 0x44, 0x44, 0x44, 0x28,
  0x38, 0x44, 0x44, 0x28, 0x7F, 0x38, 0x54, 0x54, 0x54, 0x18, 0x00, 0x08, 0x7E, 0x09, 0x02, 0x18, 0xA4, 0xA4, 0x9C, 0x78,
  0x7F, 0x08, 0x04, 0x04, 0x78, 0x00, 0x44, 0x7D, 0x40, 0x00, 0x20, 0x40, 0x40, 0x3D, 0x00, 0x7F, 0x10, 0x28, 0x44, 0x00,
  0x00, 0x41, 0x7F, 0x40, 0x00, 0x7C, 0x04, 0x78, 0x04, 0x78, 0x7C, 0x08, 0x04, 0x04, 0x78, 0x38, 0x44, 0x44, 0x44, 0x38,
  0xFC, 0x18, 0x24, 0x24, 0x18, 0x18, 0x24, 0x24, 0x18, 0xFC, 0x7C, 0x08, 0x04, 0x04, 0x08, 0x48, 0x54, 0x54, 0x54, 0x24,
  0x04, 0x04, 0x3F, 0x44, 0x24, 0x3C, 0x40, 0x40, 0x20, 0x7C, 0x1C, 0x20, 0x40, 0x20, 0x1C, 0x3C, 0x40, 0x30, 0x40, 0x3C,
  0x44, 0x28, 0x10, 0x28, 0x44, 0x4C, 0x90, 0x90, 0x90, 0x7C, 0x44, 0x64, 0x54, 0x4C, 0x44, 0x00, 0x08, 0x36, 0x41, 0x00,
  0x00, 0x00, 0x77, 0x00, 0x00, 0x00, 0x41, 0x36, 0x08, 0x00, 0x02, 0x01, 0x02, 0x04, 0x02,
};
uint8_t oledAddress = OLED_ADDR;
uint8_t oledHeight = 64;
uint8_t oledBuffer[128 * 64 / 8];

bool displayReady = false;
bool displayOn = true;
bool sensorReady = false;
bool fingerPresent = false;
uint32_t lastIr = 0;
uint8_t pageIndex = 0;

int16_t currentBpm = 0;
int16_t sessionMin = 0;
int16_t sessionMax = 0;
uint32_t sessionSum = 0;
uint16_t sessionCount = 0;

float dcIr = 0.0f;
float ampMax = 0.0f;
bool aboveThreshold = false;
uint32_t lastPeakMs = 0;
uint32_t lastBeatMs = 0;

uint16_t intervals[5] = {0, 0, 0, 0, 0};
uint8_t intervalCount = 0;
uint8_t intervalIndex = 0;

uint32_t lastSensorPollMs = 0;
uint32_t lastUiUpdateMs = 0;
uint32_t lastUiActivityMs = 0;

// ===== DECLARATIONS =====
void oledCommand(uint8_t command);
bool oledBegin(uint8_t address, uint8_t height);
void oledClear();
void oledDisplay();
void oledPixel(int16_t x, int16_t y, bool on);
void oledChar(int16_t x, int16_t y, char c, uint8_t scale);
void oledPrint(int16_t x, int16_t y, const String &text, uint8_t scale);

bool max30102Write(uint8_t reg, uint8_t value);
uint8_t max30102Read(uint8_t reg, bool &ok);
bool max30102Begin();
void max30102ReadFifo();
void processPpgSample(uint32_t ir, uint32_t red, uint32_t sampleMs);
void addInterval(uint32_t intervalMs);
void refreshBpmFromIntervals();

void recordSession(int16_t bpm);
void resetSession();
void drawScreen();
void wakeDisplay();
void sleepDisplay();
void handleButton();

// ===== SETUP =====
void setup() {
  Serial.begin(115200);
  pinMode(PIN_BUTTON, INPUT_PULLUP);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  Wire.setClock(400000);

  displayReady = oledBegin(OLED_ADDR, 64);
  sensorReady = max30102Begin();

  lastUiUpdateMs = millis();
  lastUiActivityMs = millis();
  if (displayReady) {
    displayOn = true;
    oledCommand(0xAF);
    drawScreen();
  }
}

// ===== LOOP =====
void loop() {
  handleButton();

  if (millis() - lastSensorPollMs >= 20) {
    lastSensorPollMs = millis();
    if (sensorReady) {
      max30102ReadFifo();
    }
  }

  if (fingerPresent && currentBpm > 0 && lastBeatMs > 0 && (millis() - lastBeatMs > 3000)) {
    currentBpm = 0;
  }

  if (displayOn && millis() - lastUiUpdateMs >= 1000) {
    lastUiUpdateMs = millis();
    if (currentBpm > 0) {
      recordSession(currentBpm);
    }
    Serial.print("sensor=");
    Serial.print(sensorReady ? 1 : 0);
    Serial.print(" finger=");
    Serial.print(fingerPresent ? 1 : 0);
    Serial.print(" ir=");
    Serial.print(lastIr);
    Serial.print(" amp=");
    Serial.print(ampMax, 1);
    Serial.print(" bpm=");
    Serial.println(currentBpm);
    if (displayReady) {
      drawScreen();
    }
  }

  if (displayOn && millis() - lastUiActivityMs > 15000) {
    sleepDisplay();
  }
}

// ===== FUNCTIONS =====
void oledCommand(uint8_t command) {
  Wire.beginTransmission(oledAddress);
  Wire.write(0x00);
  Wire.write(command);
  Wire.endTransmission();
}

bool oledBegin(uint8_t address, uint8_t height) {
  oledAddress = address;
  oledHeight = height == 32 ? 32 : 64;
  Wire.beginTransmission(oledAddress);
  if (Wire.endTransmission() != 0) return false;
  const uint8_t init[] = {0xAE, 0xD5, 0x80, 0xA8, (uint8_t)(oledHeight - 1), 0xD3, 0x00, 0x40,
                          0x8D, 0x14, 0x20, 0x00, 0xA1, 0xC8, 0xDA,
                          (uint8_t)(oledHeight == 64 ? 0x12 : 0x02), 0x81, 0xCF, 0xD9, 0xF1,
                          0xDB, 0x40, 0xA4, 0xA6, 0x2E, 0xAF};
  for (uint8_t i = 0; i < sizeof(init); i++) oledCommand(init[i]);
  oledClear();
  oledDisplay();
  return true;
}

void oledClear() {
  memset(oledBuffer, 0, sizeof(oledBuffer));
}

void oledDisplay() {
  oledCommand(0x21);
  oledCommand(0);
  oledCommand(127);
  oledCommand(0x22);
  oledCommand(0);
  oledCommand(oledHeight / 8 - 1);
  uint16_t total = 128 * (oledHeight / 8);
  for (uint16_t i = 0; i < total; i += 16) {
    Wire.beginTransmission(oledAddress);
    Wire.write(0x40);
    for (uint8_t j = 0; j < 16; j++) Wire.write(oledBuffer[i + j]);
    Wire.endTransmission();
  }
}

void oledPixel(int16_t x, int16_t y, bool on) {
  if (x < 0 || x >= 128 || y < 0 || y >= oledHeight) return;
  uint16_t index = x + (y / 8) * 128;
  if (on) {
    oledBuffer[index] |= (1 << (y & 7));
  } else {
    oledBuffer[index] &= ~(1 << (y & 7));
  }
}

void oledChar(int16_t x, int16_t y, char c, uint8_t scale) {
  if (c < 32 || c > 126) c = '?';
  for (uint8_t col = 0; col < 5; col++) {
    uint8_t bits = pgm_read_byte(&OLED_FONT5X7[(c - 32) * 5 + col]);
    for (uint8_t row = 0; row < 7; row++) {
      if (!(bits & (1 << row))) continue;
      for (uint8_t dx = 0; dx < scale; dx++) {
        for (uint8_t dy = 0; dy < scale; dy++) oledPixel(x + col * scale + dx, y + row * scale + dy, true);
      }
    }
  }
}

void oledPrint(int16_t x, int16_t y, const String &text, uint8_t scale) {
  for (uint16_t i = 0; i < text.length(); i++) {
    oledChar(x, y, text[i], scale);
    x += 6 * scale;
  }
}

bool max30102Write(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(MAX30102_ADDR);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}

uint8_t max30102Read(uint8_t reg, bool &ok) {
  Wire.beginTransmission(MAX30102_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) {
    ok = false;
    return 0xFF;
  }
  if (Wire.requestFrom((uint8_t)MAX30102_ADDR, (uint8_t)1) != 1) {
    ok = false;
    return 0xFF;
  }
  ok = true;
  return (uint8_t)Wire.read();
}

bool max30102Begin() {
  bool ok = false;
  uint8_t partId = max30102Read(0xFF, ok);
  if (!ok || partId != 0x15) {
    return false;
  }

  if (!max30102Write(0x09, 0x40)) return false;
  delay(100);
  max30102Write(0x04, 0x00);
  max30102Write(0x05, 0x00);
  max30102Write(0x06, 0x00);
  // 不平均、FIFO 滚动、almost-full=15；SpO2 模式，100 Hz，411 us，18 bit。
  max30102Write(0x08, 0x1F);
  max30102Write(0x09, 0x03);
  max30102Write(0x0A, 0x27);
  max30102Write(0x0C, 0x24);
  max30102Write(0x0D, 0x24);
  max30102Read(0x00, ok);
  max30102Read(0x01, ok);
  return true;
}

void max30102ReadFifo() {
  bool ok = false;
  uint8_t writePtr = max30102Read(0x04, ok);
  if (!ok) {
    sensorReady = false;
    return;
  }
  uint8_t overflow = max30102Read(0x05, ok);
  if (!ok) {
    sensorReady = false;
    return;
  }
  uint8_t readPtr = max30102Read(0x06, ok);
  if (!ok) {
    sensorReady = false;
    return;
  }

  int remaining = (int)((writePtr - readPtr + 32) % 32);
  if (remaining == 0 && overflow > 0) {
    remaining = 32;
  }

  uint32_t now = millis();
  int backlog = remaining;
  while (remaining > 0) {
    int chunk = remaining > 8 ? 8 : remaining;
    Wire.beginTransmission(MAX30102_ADDR);
    Wire.write(0x07);
    if (Wire.endTransmission(false) != 0) {
      sensorReady = false;
      return;
    }
    uint8_t received = Wire.requestFrom((uint8_t)MAX30102_ADDR, (uint8_t)(chunk * 6));
    if (received != chunk * 6) {
      while (Wire.available()) Wire.read();
      break;
    }
    for (int i = 0; i < chunk; i++) {
      uint32_t red = ((uint32_t)Wire.read() << 16) | ((uint32_t)Wire.read() << 8) | (uint32_t)Wire.read();
      uint32_t ir = ((uint32_t)Wire.read() << 16) | ((uint32_t)Wire.read() << 8) | (uint32_t)Wire.read();
      red &= 0x03FFFFUL;
      ir &= 0x03FFFFUL;
      uint32_t sampleMs = now - (uint32_t)(backlog - i - 1) * 10UL;
      processPpgSample(ir, red, sampleMs);
    }
    remaining -= chunk;
  }

  max30102Write(0x06, writePtr);
  max30102Write(0x05, 0x00);
}

void processPpgSample(uint32_t ir, uint32_t red, uint32_t sampleMs) {
  (void)red;
  lastIr = ir;
  bool nowFinger = ir > 25000UL;
  if (!nowFinger) {
    if (fingerPresent) {
      currentBpm = 0;
      ampMax = 0.0f;
      aboveThreshold = false;
      lastPeakMs = 0;
      lastBeatMs = 0;
      intervalCount = 0;
      intervalIndex = 0;
    }
    fingerPresent = false;
    dcIr = (float)ir;
    return;
  }

  if (!fingerPresent) {
    dcIr = (float)ir;
    ampMax = 0.0f;
    aboveThreshold = false;
    lastPeakMs = 0;
    lastBeatMs = 0;
  }
  fingerPresent = true;

  dcIr += ((float)ir - dcIr) * 0.01f;
  float ac = (float)ir - dcIr;

  if (ac > ampMax) {
    ampMax = ac;
  } else {
    ampMax *= 0.995f;
  }

  float threshold = ampMax * 0.55f;
  if (threshold < 40.0f) threshold = 40.0f;

  if (!aboveThreshold) {
    if (ampMax > 60.0f && ac > threshold) {
      aboveThreshold = true;
      if (lastPeakMs == 0) {
        lastPeakMs = sampleMs;
        lastBeatMs = sampleMs;
      } else {
        uint32_t interval = sampleMs - lastPeakMs;
        if (interval >= 300UL && interval <= 2000UL) {
          addInterval(interval);
          lastPeakMs = sampleMs;
          lastBeatMs = sampleMs;
        } else if (interval > 2000UL) {
          lastPeakMs = sampleMs;
        }
      }
    }
  } else if (ac < threshold * 0.35f) {
    aboveThreshold = false;
  }
}

void addInterval(uint32_t intervalMs) {
  intervals[intervalIndex] = (uint16_t)intervalMs;
  intervalIndex = (uint8_t)((intervalIndex + 1) % 5);
  if (intervalCount < 5) intervalCount++;
  refreshBpmFromIntervals();
}

void refreshBpmFromIntervals() {
  if (intervalCount < 3) return;
  uint16_t sorted[5];
  for (uint8_t i = 0; i < intervalCount; i++) sorted[i] = intervals[i];
  for (uint8_t i = 1; i < intervalCount; i++) {
    uint16_t value = sorted[i];
    int8_t j = (int8_t)i - 1;
    while (j >= 0 && sorted[j] > value) {
      sorted[j + 1] = sorted[j];
      j--;
    }
    sorted[j + 1] = value;
  }
  uint16_t median = sorted[intervalCount / 2];
  if (median < 300 || median > 2000) return;
  int16_t bpm = (int16_t)(60000UL / median);
  if (bpm >= 30 && bpm <= 200) {
    currentBpm = bpm;
  }
}

void recordSession(int16_t bpm) {
  if (bpm < 30 || bpm > 200) return;
  if (sessionCount == 0 || bpm < sessionMin) sessionMin = bpm;
  if (sessionCount == 0 || bpm > sessionMax) sessionMax = bpm;
  sessionSum += (uint16_t)bpm;
  if (sessionCount < 65535) sessionCount++;
}

void resetSession() {
  sessionMin = 0;
  sessionMax = 0;
  sessionSum = 0;
  sessionCount = 0;
}

void drawScreen() {
  if (!displayReady || !displayOn) return;
  oledClear();
  if (pageIndex == 0) {
    oledPrint(0, 0, "HEART BAND", 1);
    if (currentBpm > 0) {
      oledPrint(8, 18, String(currentBpm), 3);
    } else {
      oledPrint(8, 18, "---", 3);
    }
    oledPrint(78, 28, "BPM", 2);
    const char *status = "NO FINGER";
    if (!sensorReady) {
      status = "SENSOR ERR";
    } else if (fingerPresent && currentBpm <= 0) {
      status = "ACQUIRING";
    } else if (fingerPresent && currentBpm > 0) {
      status = "LIVE";
    }
    oledPrint(0, 50, status, 1);
    oledPrint(0, 58, "PRESS: STATS", 1);
  } else {
    oledPrint(0, 0, "SESSION", 1);
    uint16_t average = sessionCount > 0 ? (uint16_t)(sessionSum / sessionCount) : 0;
    oledPrint(0, 14, "MIN", 1);
    if (sessionMin > 0) {
      oledPrint(36, 14, String(sessionMin), 2);
    } else {
      oledPrint(36, 14, "--", 2);
    }
    oledPrint(0, 30, "AVG", 1);
    if (average > 0) {
      oledPrint(36, 30, String(average), 2);
    } else {
      oledPrint(36, 30, "--", 2);
    }
    oledPrint(0, 46, "MAX", 1);
    if (sessionMax > 0) {
      oledPrint(36, 46, String(sessionMax), 2);
    } else {
      oledPrint(36, 46, "--", 2);
    }
    oledPrint(0, 58, "HOLD 2S RESET", 1);
  }
  oledDisplay();
}

void wakeDisplay() {
  if (!displayReady) return;
  if (!displayOn) {
    displayOn = true;
    oledCommand(0xAF);
  }
  drawScreen();
}

void sleepDisplay() {
  if (!displayReady || !displayOn) return;
  oledCommand(0xAE);
  displayOn = false;
}

void handleButton() {
  static bool lastRaw = false;
  static bool stablePressed = false;
  static uint32_t rawChangedMs = 0;
  static uint32_t pressStartMs = 0;
  static bool shortActionDone = false;
  static bool longActionDone = false;

  bool raw = digitalRead(PIN_BUTTON) == LOW;
  if (raw != lastRaw) {
    lastRaw = raw;
    rawChangedMs = millis();
  }

  if (millis() - rawChangedMs >= 30 && raw != stablePressed) {
    stablePressed = raw;
    if (stablePressed) {
      pressStartMs = millis();
      shortActionDone = false;
      longActionDone = false;
      lastUiActivityMs = millis();
      wakeDisplay();
    }
  }

  if (!stablePressed) return;
  uint32_t heldMs = millis() - pressStartMs;

  // 消抖 30 ms 后再保持 20 ms 即认为完成一次短按，短按立即切页。
  if (!shortActionDone && heldMs >= 20UL) {
    shortActionDone = true;
    lastUiActivityMs = millis();
    pageIndex = (uint8_t)((pageIndex + 1) % 2);
    drawScreen();
  }

  // 长按 2 s 清零统计并回到实时页；按住期间即可看到反馈。
  if (!longActionDone && heldMs >= 2000UL) {
    longActionDone = true;
    lastUiActivityMs = millis();
    resetSession();
    pageIndex = 0;
    drawScreen();
  }
}
