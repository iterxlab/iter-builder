// NHB_AD7794 (1.2.1) against the ad7793 SPI descriptor device:
// exercises 32-ones reset, ID register read (0x60 -> 0xXB), STATUS RDY polling within CS low,
// MODE/CONFIG register writes and 24-bit DATA reads across bipolar external-ref AIN1,
// unipolar internal-ref gain-4 AIN2, bipolar gain-8 AIN3, and internal temperature sensor (CH 6),
// before and after host voltage/temperature stimuli.
#include <SPI.h>
#include <NHB_AD7794.h>

constexpr uint8_t CS_PIN = 10;
AD7794 adc(CS_PIN, 1000000, 2.5);

static uint8_t readReg8(uint8_t comm) {
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE3));
  digitalWrite(CS_PIN, LOW);
  SPI.transfer(comm);
  uint8_t v = SPI.transfer(0xFF);
  digitalWrite(CS_PIN, HIGH);
  SPI.endTransaction();
  return v;
}

static uint16_t readReg16(uint8_t comm) {
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE3));
  digitalWrite(CS_PIN, LOW);
  SPI.transfer(comm);
  uint16_t hi = SPI.transfer(0xFF);
  uint16_t lo = SPI.transfer(0xFF);
  digitalWrite(CS_PIN, HIGH);
  SPI.endTransaction();
  return (hi << 8) | lo;
}

static void dump(const char *tag) {
  uint32_t raw0 = adc.getReadingRaw(0);
  float v0 = adc.read(0);
  uint32_t raw1 = adc.getReadingRaw(1);
  float v1 = adc.read(1);
  uint32_t raw2 = adc.getReadingRaw(2);
  float v2 = adc.read(2);
  float tempC = adc.read(6);
  Serial.print(tag);
  Serial.print(' '); Serial.print(raw0);
  Serial.print(' '); Serial.print(v0, 5);
  Serial.print(' '); Serial.print(raw1);
  Serial.print(' '); Serial.print(v1, 5);
  Serial.print(' '); Serial.print(raw2);
  Serial.print(' '); Serial.print(v2, 5);
  Serial.print(' '); Serial.println(tempC, 3);
}

void setup() {
  Serial.begin(115200);
  adc.begin();

  uint8_t id = readReg8(0x60);
  uint8_t st = readReg8(0x40);
  uint16_t mode = readReg16(0x48);
  Serial.print("id "); Serial.print(id);
  Serial.print(' '); Serial.print(st);
  Serial.print(' '); Serial.println(mode);

  // CH0: bipolar, gain 1, external 2.5 V ref (defaults from constructor)
  adc.setBipolar(0, true);
  adc.setGain(0, 1);

  // CH1: unipolar, gain 4, internal 1.17 V ref
  adc.setBipolar(1, false);
  adc.setGain(1, 4);
  adc.setRefMode(1, AD7794_REF_INT);

  // CH2: bipolar, gain 8, external 2.5 V ref
  adc.setBipolar(2, true);
  adc.setGain(2, 8);

  dump("v1");
  Serial.println("ready1");
  delay(20);
  dump("v2");
  Serial.println("W1B done");
}

void loop() {}
