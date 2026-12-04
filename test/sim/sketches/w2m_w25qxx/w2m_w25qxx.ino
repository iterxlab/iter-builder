/**
 * [INPUT] SPIMemory 3.4.0, UNO SPI and host byte stimulus.
 * [OUTPUT] Serial results for normal, fast and wrapped reads.
 * [POS] W25Qxx firmware integration fixture.
 * [PROTOCOL] Winbond W25Q64JV Rev. K §8.2, Write Enable and Page Program.
 */
#include <SPIMemory.h>

SPIFlash flash(10);

void readArray(bool fast) {
  uint8_t bytes[4] = {};
  if (!flash.readByteArray(32, bytes, sizeof(bytes), fast)) return;
  Serial.print(fast ? "fast" : "normal");
  for (uint8_t b : bytes) {
    Serial.print(' ');
    Serial.print(b);
  }
  Serial.println();
}

void setup() {
  Serial.begin(115200);
  if (!flash.begin()) return;
  Serial.println(flash.getJEDECID(), HEX);
  if (!flash.eraseSector(0)) return;
  uint8_t bytes[] = {17, 0, 195, 94};
  if (!flash.writeByteArray(32, bytes, sizeof(bytes))) return;
  readArray(false);
  readArray(true);

  SPI.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
  digitalWrite(10, LOW);
  SPI.transfer(0x06);
  digitalWrite(10, HIGH);
  digitalWrite(10, LOW);
  const uint8_t program[] = {0x02, 0, 1, 0xfe, 11, 22, 33, 44};
  for (uint8_t b : program) SPI.transfer(b);
  digitalWrite(10, HIGH);
  SPI.endTransaction();
  delay(2);
  Serial.print("wrap");
  const uint16_t addresses[] = {0x100, 0x101, 0x1fe, 0x1ff};
  for (uint16_t address : addresses) {
    Serial.print(' ');
    Serial.print(flash.readByte(address));
  }
  Serial.println();
  Serial.print("before ");
  Serial.println(flash.readByte(32));
  Serial.println("ready");
  uint8_t live;
  do { delay(1); live = flash.readByte(32); } while (live == 17);
  Serial.print("live ");
  Serial.println(live);
  Serial.println("W2M done");
}
void loop() {}
