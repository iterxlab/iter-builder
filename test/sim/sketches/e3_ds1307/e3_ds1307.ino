// RTClib: fixed address must reject an unpowered DS1307, then read/write BCD and NVRAM.
#include <Wire.h>
#include <RTClib.h>
RTC_DS1307 rtc;

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  if (rtc.begin()) return;
  Serial.println("rtc absent");
  delay(120);
  if (!rtc.begin() || rtc.isrunning()) return;
  rtc.adjust(DateTime(2024, 2, 28, 23, 59, 59));
  rtc.writenvram(7, 0xA5);
  Serial.print("ram "); Serial.println(rtc.readnvram(7), HEX);
  delay(1100);
  const DateTime now = rtc.now();
  Serial.print("date "); Serial.print(now.year()); Serial.print(' ');
  Serial.print(now.month()); Serial.print(' '); Serial.print(now.day()); Serial.print(' ');
  Serial.print(now.hour()); Serial.print(' '); Serial.print(now.minute()); Serial.print(' ');
  Serial.println(now.second());
  Serial.println("E3 done");
}

void loop() {}