// delay()-dominated synthetic sketch (from the esp-emu native benchmark idle sketch) plus a button and two LEDs:
// GPIO5 follows the button (polled every 10 ms), GPIO6 blinks with a 250 ms delay() rhythm, the serial line reports millis() every 500 ms.
const int BUTTON = 4, FOLLOW = 5, BLINK = 6;
void setup() {
  Serial.begin(115200);
  pinMode(BUTTON, INPUT_PULLUP);
  pinMode(FOLLOW, OUTPUT);
  pinMode(BLINK, OUTPUT);
}
void loop() {
  static unsigned long lastReport = 0, lastBlink = 0;
  static bool blink = false;
  digitalWrite(FOLLOW, digitalRead(BUTTON) == LOW ? HIGH : LOW);
  unsigned long now = millis();
  if (now - lastBlink >= 250) { lastBlink = now; blink = !blink; digitalWrite(BLINK, blink); }
  if (now - lastReport >= 500) { lastReport = now; Serial.printf("T %lu\n", now); }
  delay(10);
}
