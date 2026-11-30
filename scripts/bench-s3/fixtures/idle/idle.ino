// delay() 固件（传感器类）：每 5ms 轮询一次按键
static const int benchEdit = 0;
const int PIN_BTN = 4, PIN_LED = 5;
bool led = false, last = true; unsigned long lastPrint = 0;
void setup() { Serial.begin(115200); pinMode(PIN_BTN, INPUT_PULLUP); pinMode(PIN_LED, OUTPUT); digitalWrite(PIN_LED, LOW); Serial.println("BOOT idle"); }
void loop() {
  delay(5);
  bool now = digitalRead(PIN_BTN);
  if (last && !now) { led = !led; digitalWrite(PIN_LED, led); Serial.printf("press led=%d edit=%d\n", led, benchEdit); }
  last = now;
  unsigned long m = millis(); if (m - lastPrint >= 500) { lastPrint = m; Serial.printf("t=%lu\n", m); }
}
