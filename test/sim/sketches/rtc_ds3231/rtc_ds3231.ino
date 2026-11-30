// Adafruit RTClib 读 DS3231：开机时间、走时、温度、OSF；adjust() 写入后继续走时
#include <RTClib.h>

RTC_DS3231 rtc;

void printTime(const char *tag) {
  DateTime t = rtc.now();
  char buf[24];
  snprintf(buf, sizeof buf, "%04d-%02d-%02dT%02d:%02d:%02d", t.year(), t.month(), t.day(), t.hour(), t.minute(), t.second());
  Serial.print(tag);
  Serial.println(buf);
}

void setup() {
  Serial.begin(115200);
  if (!rtc.begin()) { Serial.println("no-rtc"); return; }
  Serial.print("lost=");
  Serial.println(rtc.lostPower());
  printTime("t0=");
  Serial.print("temp=");
  Serial.println(rtc.getTemperature());
  delay(1500);
  printTime("t1=");
  rtc.adjust(DateTime(2030, 1, 2, 3, 4, 5));
  delay(1200);
  printTime("t2=");
  Serial.print("dow=");
  Serial.println(rtc.now().dayOfTheWeek());
}

void loop() {}
