// model-matrix: Adafruit PN532 1.3.4 — examples/readMifare core calls over I2C (IRQ G0, RSTPD_N G1).
#include "mm_pins.h"
#include <Wire.h>
#include <Adafruit_PN532.h>
Adafruit_PN532 nfc(MM_G0, MM_G1);
uint8_t uid[7]; uint8_t uidLen = 0;
bool readCard(const char *tag) {
  if (!nfc.readPassiveTargetID(PN532_MIFARE_ISO14443A, uid, &uidLen, 3000)) { MM_FAIL("no card"); return false; }
  Serial.print("MM "); Serial.print(tag); Serial.print(' ');
  for (uint8_t i = 0; i < uidLen; i++) { if (uid[i] < 0x10) Serial.print('0'); Serial.print(uid[i], HEX); }
  Serial.print(' '); Serial.println(uidLen);
  return true;
}
void setup() {
  MM_BEGIN();
  nfc.begin();
  uint32_t version = nfc.getFirmwareVersion();
  if (!version) { MM_FAIL("no PN532"); return; }
  Serial.print("MM fw "); Serial.println(version, HEX);
  nfc.SAMConfig();
  Serial.println("MM ready");
  if (!readCard("first")) return;
  uint8_t keya[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
  uint8_t ok = nfc.mifareclassic_AuthenticateBlock(uid, uidLen, 4, 0, keya);
  Serial.print("MM auth "); Serial.println(ok);
  delay(200);
  if (!readCard("second")) return;
  MM_DONE();
}
void loop() {}
