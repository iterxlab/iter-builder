// B2 audio-amp: the firmware only drives amplifier control pins (no library: digitalWrite is the whole interface).
// PAM8403 SHDN = D4, MUTE = D5 (both low-active); TPA2005D1 SHUTDOWN = D6 (low-active); LM4871 SHUTDOWN = D7 (high-active).
// Phase 1: everything off (PAM8403 out of shutdown but muted). Phase 2: unmute / enable all three at the same instant.
void setup() {
  Serial.begin(115200);
  pinMode(4, OUTPUT); pinMode(5, OUTPUT); pinMode(6, OUTPUT); pinMode(7, OUTPUT);
  digitalWrite(4, HIGH);
  digitalWrite(5, LOW);
  digitalWrite(6, LOW);
  digitalWrite(7, HIGH);
  delay(20);
  Serial.println("off");
  PORTD = (PORTD & 0x0f) | 0x70;  // D4 high, D5 high (unmute), D6 high (TPA on), D7 low (LM4871 on): one port write
  delay(100);
  Serial.println("amp done");
}

void loop() {}
