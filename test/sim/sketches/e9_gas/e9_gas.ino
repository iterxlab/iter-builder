/*
 * [INPUT]: UNO. A PMS3003 on SoftwareSerial (RX D7, TX D6) read with PMS Library 1.1.0 (active mode), and a Winsen ZE08-CH2O on SoftwareSerial
 *          (RX D9, TX D8) read by hand from its manual: one active upload frame, then Q&A mode and one 0x86 read.
 * [OUTPUT]: "pms <PM2.5 atm> <PM10 atm>", "ze active <ppb> <full>", "ze qa <ug> <ppb>", then "gas done".
 * [POS]: Real firmware fixture for gas.firmware.test.mjs.
 */
#include <PMS.h>
#include <SoftwareSerial.h>

SoftwareSerial pmsPort(7, 6);
SoftwareSerial ze(9, 8);
PMS pms(pmsPort);
PMS::DATA data;

bool zeFrame(uint8_t *f, uint16_t ms) {
  uint8_t n = 0; uint32_t t = millis();
  while (millis() - t < ms) {
    if (!ze.available()) continue;
    uint8_t b = ze.read();
    if (n == 0 && b != 0xFF) continue;
    f[n++] = b;
    if (n == 9) {
      uint8_t s = 0;
      for (uint8_t i = 1; i < 8; i++) s += f[i];
      if ((uint8_t)(~s + 1) == f[8]) return true;
      n = 0;
    }
  }
  return false;
}

void zeSend(uint8_t cmd, uint8_t arg) {
  uint8_t f[9] = {0xFF, 0x01, cmd, arg, 0, 0, 0, 0, 0};
  uint8_t s = 0;
  for (uint8_t i = 1; i < 8; i++) s += f[i];
  f[8] = ~s + 1;
  ze.write(f, 9);
}

void setup() {
  Serial.begin(115200);
  pmsPort.begin(9600); ze.begin(9600);
  pmsPort.listen();
  if (pms.readUntil(data, 4000)) { Serial.print(F("pms ")); Serial.print(data.PM_AE_UG_2_5); Serial.print(' '); Serial.println(data.PM_AE_UG_10_0); }
  else Serial.println(F("pms none"));

  ze.listen();
  uint8_t f[9];
  if (zeFrame(f, 2000)) { Serial.print(F("ze active ")); Serial.print((f[4] << 8) | f[5]); Serial.print(' '); Serial.println((f[6] << 8) | f[7]); }
  zeSend(0x78, 0x41);  // Q&A mode
  delay(1500);
  while (ze.available()) ze.read();
  zeSend(0x86, 0x00);
  if (zeFrame(f, 500)) { Serial.print(F("ze qa ")); Serial.print((f[2] << 8) | f[3]); Serial.print(' '); Serial.println((f[6] << 8) | f[7]); }
  Serial.println(F("gas done"));
}

void loop() {}
