// E5 mfrc522: MFRC522 1.4.12 (miguelbalboa) over hardware SPI. Prints the chip version, the empty-field REQA
// timeout, a 4-byte Classic 1K card (UID, SAK, type), HaltA and the halted card ignoring REQA but answering WUPA,
// then a 7-byte Ultralight put in its place. The host presents the cards on "ready" and "swap".
#include <SPI.h>
#include <MFRC522.h>

#if defined(ARDUINO_ARCH_ESP32)
const uint8_t RST_PIN = 3;
#else
const uint8_t RST_PIN = 9;
#endif

MFRC522 rfid(SS, RST_PIN);

static bool waitCard(unsigned long ms) {
  unsigned long start = millis();
  while (millis() - start < ms) {
    if (rfid.PICC_IsNewCardPresent() && rfid.PICC_ReadCardSerial()) return true;
    delay(10);
  }
  return false;
}

static void printCard() {
  Serial.print("card ");
  for (byte i = 0; i < rfid.uid.size; i++) {
    if (rfid.uid.uidByte[i] < 0x10) Serial.print('0');
    Serial.print(rfid.uid.uidByte[i], HEX);
  }
  Serial.print(" sak ");
  Serial.print(rfid.uid.sak, HEX);
  Serial.print(" type ");
  Serial.println(rfid.PICC_GetTypeName(rfid.PICC_GetType(rfid.uid.sak)));
}

void setup() {
  Serial.begin(115200);
  SPI.begin();
  rfid.PCD_Init();
  Serial.print("version ");
  Serial.println(rfid.PCD_ReadRegister(MFRC522::VersionReg), HEX);
  unsigned long t0 = micros();
  bool empty = rfid.PICC_IsNewCardPresent();
  Serial.print("empty ");
  Serial.print(empty);
  Serial.print(' ');
  Serial.println(micros() - t0);
  Serial.println("ready");
  if (!waitCard(3000)) { Serial.println("no card"); return; }
  printCard();
  Serial.print("halt ");
  Serial.println(rfid.PICC_HaltA());
  Serial.print("after halt ");
  Serial.println(rfid.PICC_IsNewCardPresent());
  byte atqa[2];
  byte size = sizeof(atqa);
  byte status = rfid.PICC_WakeupA(atqa, &size);
  Serial.print("wupa ");
  Serial.print(status);
  Serial.print(' ');
  Serial.println(atqa[0], HEX);
  rfid.PICC_HaltA();
  Serial.println("swap");
  if (!waitCard(3000)) { Serial.println("no second card"); return; }
  printCard();
  rfid.PICC_HaltA();
  Serial.println("RFID done");
}

void loop() {}
