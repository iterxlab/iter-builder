// Two N-MOS low-side switches on ESP32-C3 LEDC, each switching a brushed motor whose other end is on the supply.
// GPIO4 -> Q1 (motor with a freewheel diode), GPIO5 -> Q2 (no diode). Gates have pull-downs on the board.
// 0..300 ms: pins not attached (MCU does not drive the gates); 300..1300 ms: 20 kHz 8-bit duty 102 (39.84 %);
// 1300 ms on: duty 0 (switches off).
const int GATE1 = 4;
const int GATE2 = 5;

void setup() {
  delay(300);
  ledcAttach(GATE1, 20000, 8);
  ledcAttach(GATE2, 20000, 8);
  ledcWrite(GATE1, 102);
  ledcWrite(GATE2, 102);
  delay(1000);
  ledcWrite(GATE1, 0);
  ledcWrite(GATE2, 0);
}

void loop() {
  delay(1000);
}
