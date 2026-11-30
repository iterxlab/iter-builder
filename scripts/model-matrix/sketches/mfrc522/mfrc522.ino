// model-matrix: MFRC522 1.4.12 — examples/ReadNUID (UID) + examples/ReadAndWrite (PCD_Authenticate on block 4). SPI, CS on MM_CS, RST on MM_RST.
#include "mm_pins.h"
#include <SPI.h>
#include <MFRC522.h>
MFRC522 rfid(MM_CS, MM_RST);
bool waitCard(const char *tag) {
  unsigned long start = millis();
  while (millis() - start < 3000) {
    if (rfid.PICC_IsNewCardPresent() && rfid.PICC_ReadCardSerial()) {
      Serial.print("MM "); Serial.print(tag); Serial.print(' ');
      for (byte i = 0; i < rfid.uid.size; i++) { if (rfid.uid.uidByte[i] < 0x10) Serial.print('0'); Serial.print(rfid.uid.uidByte[i], HEX); }
      Serial.print(' '); Serial.println(rfid.uid.sak);
      return true;
    }
    delay(10);
  }
  MM_FAIL("no card");
  return false;
}
void setup() {
  MM_BEGIN();
  SPI.begin();
  rfid.PCD_Init();
  Serial.print("MM version "); Serial.println(rfid.PCD_ReadRegister(MFRC522::VersionReg));
  Serial.println("MM ready");
  if (!waitCard("first")) return;
  MFRC522::MIFARE_Key key;
  for (byte i = 0; i < 6; i++) key.keyByte[i] = 0xFF;
  MFRC522::StatusCode status = rfid.PCD_Authenticate(MFRC522::PICC_CMD_MF_AUTH_KEY_A, 4, &key, &rfid.uid);
  Serial.print("MM auth "); Serial.println((int)status);
  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();
  if (!waitCard("second")) return;
  rfid.PICC_HaltA();
  MM_DONE();
}
void loop() {}
