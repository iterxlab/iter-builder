// SimpleFOCDrivers MT6816 (1.0.9) against the mt6816 SPI descriptor device:
// reads 14-bit raw angle and No_Mag_Warning via MT6816::readRawAngle() (two 16-bit SPI_MODE3
// transfers 0x8300 / 0x8400 with even parity check), plus direct 0x05 Over_Speed and burst 0x03..0x05 reads,
// across host angle / noMag / overSpeed stimuli.
#include <SPI.h>
#include <SimpleFOC.h>
#include <SimpleFOCDrivers.h>
#include <encoders/mt6816/MT6816.h>

constexpr int CS_PIN = 10;
MT6816 encoder(MT6816SPISettings, CS_PIN);

static uint8_t readReg(uint8_t reg) {
  SPI.beginTransaction(MT6816SPISettings);
  digitalWrite(CS_PIN, LOW);
  uint16_t word = SPI.transfer16(((uint16_t)(0x80 | reg)) << 8);
  digitalWrite(CS_PIN, HIGH);
  SPI.endTransaction();
  return (uint8_t)(word & 0xFF);
}

static void burstRead(uint8_t out[3]) {
  SPI.beginTransaction(MT6816SPISettings);
  digitalWrite(CS_PIN, LOW);
  SPI.transfer(0x83);
  out[0] = SPI.transfer(0x00);
  out[1] = SPI.transfer(0x00);
  out[2] = SPI.transfer(0x00);
  digitalWrite(CS_PIN, HIGH);
  SPI.endTransaction();
}

static void dump(const char *tag) {
  uint16_t raw = encoder.readRawAngle();
  uint8_t noMag = encoder.isNoMagneticReading() ? 1 : 0;
  uint8_t reg05 = readReg(0x05);
  uint8_t burst[3] = {0, 0, 0};
  burstRead(burst);
  Serial.print(tag);
  Serial.print(' '); Serial.print(raw);
  Serial.print(' '); Serial.print(noMag);
  Serial.print(' '); Serial.print(reg05);
  Serial.print(' '); Serial.print(burst[0]);
  Serial.print(' '); Serial.print(burst[1]);
  Serial.print(' '); Serial.println(burst[2]);
}

void setup() {
  Serial.begin(115200);
  encoder.init(&SPI);
  dump("a");
  Serial.println("ready1");
  delay(20);
  dump("b");
  Serial.println("ready2");
  delay(20);
  dump("c");
  Serial.println("W1B done");
}

void loop() {}
