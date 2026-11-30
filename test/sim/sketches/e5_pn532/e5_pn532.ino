// E5 pn532: Adafruit PN532 1.3.4 over I2C (address 0x24, IRQ and RSTPD_N wired). Prints the firmware version, an empty-field
// read that the library gives up on after 200 ms, a 4-byte Classic 1K card, the same card read again while it rests on the
// reader, then a 7-byte Ultralight put in its place. The host presents the cards on "ready" and "swap".
#include <Wire.h>
#include <Adafruit_PN532.h>

#if defined(ARDUINO_ARCH_ESP32)
const uint8_t IRQ_PIN = 3;
const uint8_t RST_PIN = 4;
#else
const uint8_t IRQ_PIN = 2;
const uint8_t RST_PIN = 3;
#endif

Adafruit_PN532 nfc(IRQ_PIN, RST_PIN);

static void printCard(const char *label, const uint8_t *uid, uint8_t len, unsigned long us) {
  Serial.print(label);
  Serial.print(' ');
  for (uint8_t i = 0; i < len; i++) {
    if (uid[i] < 0x10) Serial.print('0');
    Serial.print(uid[i], HEX);
  }
  Serial.print(" len ");
  Serial.print(len);
  Serial.print(" us ");
  Serial.println(us);
}

void setup() {
  Serial.begin(115200);
  nfc.begin();
  uint32_t version = nfc.getFirmwareVersion();
  Serial.print("fw ");
  Serial.println(version, HEX);
  uint8_t uid[7];
  uint8_t len = 0;
  unsigned long t0 = millis();
  bool found = nfc.readPassiveTargetID(PN532_MIFARE_ISO14443A, uid, &len, 200);
  Serial.print("empty ");
  Serial.print(found);
  Serial.print(' ');
  Serial.println(millis() - t0);
  Serial.println("ready");
  t0 = micros();
  if (!nfc.readPassiveTargetID(PN532_MIFARE_ISO14443A, uid, &len)) { Serial.println("no card"); return; }
  printCard("card", uid, len, micros() - t0);
  t0 = micros();
  if (!nfc.readPassiveTargetID(PN532_MIFARE_ISO14443A, uid, &len)) { Serial.println("no second read"); return; }
  printCard("again", uid, len, micros() - t0);
  Serial.println("swap");
  t0 = micros();
  if (!nfc.readPassiveTargetID(PN532_MIFARE_ISO14443A, uid, &len)) { Serial.println("no second card"); return; }
  printCard("card", uid, len, micros() - t0);
  Serial.println("PN532 done");
}

void loop() {}
