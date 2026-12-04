/**
 * [INPUT]: Arduino SD 1.3.0 over UNO SPI, with SEED.TXT on the inserted card.
 * [OUTPUT]: Serial readbacks of SEED.TXT and a new LOG.TXT, followed by W2M done.
 * [POS]: Firmware acceptance fixture for the sd-card simulator.
 * [PROTOCOL]: SD Physical Layer Simplified Specification v3.01 §§7.2–7.3,
 * Microsoft FAT Specification (August 30, 2005) §§3–6.
 */
#include <SPI.h>
#include <SD.h>

bool readExact(const char *name, const char *expected, const __FlashStringHelper *label) {
  File file = SD.open(name, FILE_READ);
  char bytes[16];
  if (!file || file.size() != strlen(expected) || file.size() >= sizeof(bytes)) return false;
  const size_t count = file.size();
  const int got = file.read(bytes, count);
  file.close();
  if (got != (int)count || memcmp(bytes, expected, count) != 0) return false;
  bytes[count] = '\0';
  Serial.print(label);
  Serial.println(bytes);
  return true;
}

void setup() {
  Serial.begin(115200);
  pinMode(8, INPUT_PULLUP);
  if (digitalRead(8) != LOW) { Serial.println(F("card absent")); return; }
  if (!SD.begin(10)) { Serial.println(F("mount failed")); return; }
  if (!readExact("SEED.TXT", "ITERX_SEED_42", F("seed "))) { Serial.println(F("seed failed")); return; }
  File log = SD.open("LOG.TXT", FILE_WRITE);
  if (!log) { Serial.println(F("create failed")); return; }
  const size_t written = log.print(F("WAVE2_OK_99"));
  log.close();
  if (written != 11 || !SD.exists("LOG.TXT") || !readExact("LOG.TXT", "WAVE2_OK_99", F("log "))) {
    Serial.println(F("log failed"));
    return;
  }
  Serial.println(F("W2M done"));
}

void loop() {}
