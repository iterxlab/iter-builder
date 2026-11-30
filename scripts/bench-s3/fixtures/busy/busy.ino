// 忙循环固件（游戏类最坏情况）：一直在算，按键边沿切换 LED 并打印
static const int benchEdit = 0;
const int PIN_BTN = 4, PIN_LED = 5;
bool led = false, last = true; unsigned long n = 0, lastPrint = 0;
void setup() { Serial.begin(115200); pinMode(PIN_BTN, INPUT_PULLUP); pinMode(PIN_LED, OUTPUT); digitalWrite(PIN_LED, LOW); Serial.println("BOOT busy"); }
void loop() {
  n++;
  bool now = digitalRead(PIN_BTN);
  if (last && !now) { led = !led; digitalWrite(PIN_LED, led); Serial.printf("press led=%d edit=%d\n", led, benchEdit); }
  last = now;
  unsigned long m = millis(); if (m - lastPrint >= 500) { lastPrint = m; Serial.printf("t=%lu\n", m); }
}
