// ===== INCLUDES =====
#include <Wire.h>
#include <U8g2lib.h>
#include <Adafruit_SHT4x.h>
#include <RTClib.h>
#include <stdio.h>
#include <string.h>

// ===== DEFINES =====
#define I2C_SCL_PIN 10
#define I2C_SDA_PIN 3
#define DISPLAY_I2C_ADDRESS 0x3C
#define RTC_POLL_MS 200
#define TEMP_POLL_MS 2000
#define SERIAL_BAUD 115200

// ===== GLOBALS =====
U8G2_SH1106_128X64_NONAME_F_HW_I2C display(U8G2_R0, U8X8_PIN_NONE);
Adafruit_SHT4x sht4;
RTC_DS3231 rtc;

bool displayReady = false;
bool shtReady = false;
bool rtcReady = false;

char timeText[8] = "--:--";
char tempText[12] = "--.-";
char lastTimeText[8] = "";
char lastTempText[12] = "";
unsigned long lastRtcPoll = 0;
unsigned long lastTempPoll = 0;
bool forceRedraw = true;

char serialBuf[48];
uint8_t serialLen = 0;

// ===== DECLARATIONS =====
void readClock();
void readTemperature();
void renderScreen();
void processSerial();
void handleCommand(const char *cmd);
void setRtcFromText(const char *text);

// ===== SETUP =====
void setup() {
  Serial.begin(SERIAL_BAUD);

  Wire.setPins(I2C_SDA_PIN, I2C_SCL_PIN);
  Wire.begin();
  Wire.setClock(100000);

  displayReady = display.begin();
  if (displayReady) {
    display.enableUTF8Print();
  }

  shtReady = sht4.begin(&Wire);
  if (shtReady) {
    sht4.setPrecision(SHT4X_HIGH_PRECISION);
    sht4.setHeater(SHT4X_NO_HEATER);
  }

  rtcReady = rtc.begin(&Wire);
  if (rtcReady) {
    DateTime now = rtc.now();
    if (now.year() < 2020) {
      rtc.adjust(DateTime(F(__DATE__), F(__TIME__)));
    }
  }

  readClock();
  readTemperature();
  forceRedraw = true;
  renderScreen();
  lastRtcPoll = millis();
  lastTempPoll = millis();
}

// ===== LOOP =====
void loop() {
  processSerial();

  unsigned long nowMs = millis();
  if (nowMs - lastRtcPoll >= RTC_POLL_MS) {
    lastRtcPoll = nowMs;
    readClock();
  }
  if (nowMs - lastTempPoll >= TEMP_POLL_MS) {
    lastTempPoll = nowMs;
    readTemperature();
  }

  if (forceRedraw || strcmp(timeText, lastTimeText) != 0 ||
      strcmp(tempText, lastTempText) != 0) {
    renderScreen();
  }
}

// ===== FUNCTIONS =====
void readClock() {
  if (!rtcReady) {
    strcpy(timeText, "--:--");
    return;
  }
  DateTime now = rtc.now();
  snprintf(timeText, sizeof(timeText), "%02u:%02u",
           (unsigned)now.hour(), (unsigned)now.minute());
}

void readTemperature() {
  if (!shtReady) {
    strcpy(tempText, "--.-");
    return;
  }
  sensors_event_t humidity;
  sensors_event_t temp;
  if (sht4.getEvent(&humidity, &temp)) {
    snprintf(tempText, sizeof(tempText), "%.1f", temp.temperature);
  } else {
    strcpy(tempText, "--.-");
  }
}

void renderScreen() {
  if (!displayReady) {
    return;
  }

  display.clearBuffer();

  display.setFont(u8g2_font_logisoso30_tn);
  int16_t timeWidth = display.getStrWidth(timeText);
  display.drawStr((128 - timeWidth) / 2, 34, timeText);

  char tempLine[24];
  snprintf(tempLine, sizeof(tempLine), "室内 %s℃", tempText);
  display.setFont(u8g2_font_wqy12_t_gb2312);
  int16_t tempWidth = display.getUTF8Width(tempLine);
  display.drawUTF8((128 - tempWidth) / 2, 58, tempLine);

  display.sendBuffer();

  strcpy(lastTimeText, timeText);
  strcpy(lastTempText, tempText);
  forceRedraw = false;
}

void processSerial() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r' || c == '\n') {
      if (serialLen > 0) {
        serialBuf[serialLen] = '\0';
        handleCommand(serialBuf);
        serialLen = 0;
      }
    } else if (serialLen < sizeof(serialBuf) - 1) {
      serialBuf[serialLen++] = c;
    }
  }
}

void handleCommand(const char *cmd) {
  if (strncmp(cmd, "SET ", 4) == 0) {
    setRtcFromText(cmd + 4);
  } else if (cmd[0] == 'T' || cmd[0] == 't') {
    setRtcFromText(cmd + 1);
  } else {
    Serial.println("ERR");
  }
}

void setRtcFromText(const char *text) {
  int y, mo, d, h, mi, s;
  int fields = sscanf(text, "%d-%d-%d %d:%d:%d", &y, &mo, &d, &h, &mi, &s);
  if (fields != 6) {
    fields = sscanf(text, "%d-%d-%dT%d:%d:%d", &y, &mo, &d, &h, &mi, &s);
  }

  bool valid = fields == 6 && y >= 2020 && mo >= 1 && mo <= 12 &&
               d >= 1 && d <= 31 && h >= 0 && h < 24 && mi >= 0 &&
               mi < 60 && s >= 0 && s < 60;
  if (!valid || !rtcReady) {
    Serial.println("ERR");
    return;
  }

  rtc.adjust(DateTime((uint16_t)y, (uint8_t)mo, (uint8_t)d,
                      (uint8_t)h, (uint8_t)mi, (uint8_t)s));
  readClock();
  forceRedraw = true;
  Serial.println("OK");
}
