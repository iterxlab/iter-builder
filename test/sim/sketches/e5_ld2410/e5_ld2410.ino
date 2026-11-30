/*
 * [INPUT]: MyLD2410 1.2.8 on ESP32-C3 Serial1 at the LD2410 default 256000 8N1 (RX GPIO7, TX GPIO6) and the OUT pin on GPIO5.
 * [OUTPUT]: Firmware version and parameters read in configuration mode, basic and engineering report frames,
 *           a rejected farthest gate, and OUT falling after the configured no-one duration.
 * [POS]: Real firmware fixture for ld2410.firmware.test.mjs; every value printed comes from the radar over UART or from OUT.
 */
#include <MyLD2410.h>

const uint8_t RX_PIN = 7, TX_PIN = 6, OUT_PIN = 5;
MyLD2410 radar(Serial1);

bool nextData(unsigned long ms) {
  unsigned long start = millis();
  while (millis() - start < ms) {
    if (radar.check() == MyLD2410::Response::DATA) return true;
  }
  return false;
}

void report(const char *tag) {
  Serial.print(tag); Serial.print(' ');
  Serial.print(radar.getStatus()); Serial.print(' ');
  Serial.print(radar.movingTargetDistance()); Serial.print(' ');
  Serial.print(radar.movingTargetSignal()); Serial.print(' ');
  Serial.print(radar.stationaryTargetDistance()); Serial.print(' ');
  Serial.print(radar.stationaryTargetSignal()); Serial.print(' ');
  Serial.print(radar.detectedDistance()); Serial.print(' ');
  Serial.println(digitalRead(OUT_PIN));
}

bool waitStatus(byte status, unsigned long ms) {
  unsigned long start = millis();
  while (millis() - start < ms) {
    if (nextData(200) && radar.getStatus() == status) return true;
  }
  return false;
}

void setup() {
  Serial.begin(115200);
  pinMode(OUT_PIN, INPUT);
  Serial1.begin(LD2410_BAUD_RATE, SERIAL_8N1, RX_PIN, TX_PIN);
  if (!radar.begin()) { Serial.println("no radar"); return; }
  Serial.print("fw "); Serial.println(radar.getFirmware());
  Serial.print("gates "); Serial.print(radar.getMaxMovingGate()); Serial.print(' ');
  Serial.print(radar.getMaxStationaryGate()); Serial.print(' '); Serial.println(radar.getNoOneWindow());
  if (!waitStatus(1, 1000)) { Serial.println("no moving"); return; }
  report("moving");
  Serial.println("ready");
  if (!waitStatus(2, 8000)) { Serial.println("no still"); return; }
  report("still");
  // 0x0060 accepts 2..8 only: a farthest stationary gate of 1 is refused by the radar.
  Serial.print("gate1 "); Serial.println(radar.setMaxGate(8, 1, 1));
  Serial.print("gate8 "); Serial.println(radar.setMaxGate(8, 8, 1));
  // MyLD2410 stays in configuration mode after a refused command; the radar does not report until it ends.
  radar.configMode(false);
  if (!radar.enhancedMode(true) || !nextData(300) || !radar.inEnhancedMode()) { Serial.println("no engineering"); return; }
  const MyLD2410::ValuesArray &still = radar.getStationarySignals();
  Serial.print("eng "); Serial.print(still.N); Serial.print(' '); Serial.println(still.values[2]);
  radar.enhancedMode(false);
  Serial.println("leave");
  unsigned long left = millis();
  while (digitalRead(OUT_PIN) == HIGH && millis() - left < 3000) delay(1);
  Serial.print("low "); Serial.println(millis() - left);
  if (!waitStatus(0, 1000)) { Serial.println("no empty"); return; }
  report("empty");
  Serial.println("LD2410 done");
}

void loop() {}
