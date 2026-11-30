/*
 * [INPUT]: MyLD2410 1.2.8 on ESP32-C3 Serial1 at 256000 8N1 (RX GPIO7, TX GPIO6), OUT on GPIO5, against an LD2410C.
 * [OUTPUT]: the MAC, the light-assisted OUT configuration read back, the resolution before and after a reboot, OUT and the light level from
 *           engineering frames as the scene's light changes; ends with "LD2410C done".
 * [POS]: Real firmware fixture for ld2410.firmware.test.mjs (LD2410B/C extras of the ld2410 model).
 */
#include <MyLD2410.h>

const uint8_t RX_PIN = 7, TX_PIN = 6, OUT_PIN = 5;
MyLD2410 radar(Serial1);

bool nextData(unsigned long ms) {
  unsigned long start = millis();
  while (millis() - start < ms) if (radar.check() == MyLD2410::Response::DATA) return true;
  return false;
}

void setup() {
  Serial.begin(115200);
  pinMode(OUT_PIN, INPUT);
  Serial1.begin(LD2410_BAUD_RATE, SERIAL_8N1, RX_PIN, TX_PIN);
  delay(200);
  if (!radar.begin()) { Serial.println("no radar"); return; }
  Serial.print("mac "); Serial.println(radar.getMACstr());
  radar.setAuxControl(LightControl::LIGHT_BELOW_THRESHOLD, 0x60, OutputControl::DEFAULT_LOW);
  radar.requestAuxConfig();
  Serial.print("aux "); Serial.print((int)radar.getLightControl()); Serial.print(' '); Serial.print(radar.getLightThreshold()); Serial.print(' ');
  Serial.println((int)radar.getOutputControl());
  radar.setResolution(true);
  Serial.print("res "); Serial.println(radar.getResolution());
  radar.requestReboot();
  delay(1500);
  radar.requestResolution();
  Serial.print("res2 "); Serial.println(radar.getResolution());
  radar.enhancedMode(true);
  nextData(500); nextData(500);
  Serial.print("dark "); Serial.print(radar.getLightLevel()); Serial.print(' '); Serial.println(digitalRead(OUT_PIN));
  Serial.println("bright");
  delay(400);
  nextData(500); nextData(500);
  Serial.print("lit "); Serial.print(radar.getLightLevel()); Serial.print(' '); Serial.print(radar.getStatus()); Serial.print(' '); Serial.println(digitalRead(OUT_PIN));
  Serial.println("LD2410C done");
}

void loop() {}
