// model-matrix: RTClib 2.1.4 - examples/ds3231 core calls (begin, now, adjust, writeSqwPinMode, getTemperature).
#define MM_RTC 3231
#include "mm_pins.h"
#include <Wire.h>
#include <RTClib.h>
#if MM_RTC == 3231
RTC_DS3231 rtc;
#else
RTC_DS1307 rtc;
#endif
void printTime(const char *tag) {
  DateTime t = rtc.now();  // read before printing: the runner changes the scene as soon as "MM first" appears
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  Serial.print(t.year()); Serial.print(' '); Serial.print(t.month()); Serial.print(' '); Serial.print(t.day()); Serial.print(' ');
  Serial.print(t.hour()); Serial.print(' '); Serial.print(t.minute()); Serial.print(' '); Serial.println(t.second());
}
void setup() {
  MM_BEGIN();
  Wire.begin();
  if (!rtc.begin()) { MM_FAIL("begin"); return; }
  printTime("first");
#if MM_RTC == 3231
  Serial.print("MM temp "); Serial.println(rtc.getTemperature(), 2);
#endif
  delay(150);  // the runner changes the scene when it sees "MM first"
  printTime("second");
  rtc.adjust(DateTime(2024, 2, 28, 23, 59, 59));
  delay(1100);
  printTime("third");
#if MM_RTC == 3231
  rtc.writeSqwPinMode(DS3231_SquareWave1Hz);
#else
  rtc.writeSqwPinMode(DS1307_SquareWave1HZ);
#endif
  MM_DONE();
}
void loop() {}
