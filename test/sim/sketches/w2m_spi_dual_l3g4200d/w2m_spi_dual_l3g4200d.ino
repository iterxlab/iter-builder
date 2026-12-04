// [INPUT] Adafruit BusIO 1.17.4 and Pololu L3G 3.0.0 on UNO SPI and Wire.
// [OUTPUT] WHO_AM_I and signed XYZ counts from both SPI modes and I2C.
// [POS] L3G4200D firmware fixture for w2m-spi-dual.test.mjs.
// [PROTOCOL] ST L3G4200D MEMS motion sensor, Doc ID 17116 Rev 3, §§5.1–5.2, 7.2, 7.5, 7.10–7.12.
#include <Wire.h>
#include <Adafruit_SPIDevice.h>
#include <L3G.h>

Adafruit_SPIDevice mode0(10, 1000000, SPI_BITORDER_MSBFIRST, SPI_MODE0);
Adafruit_SPIDevice mode3(10, 1000000, SPI_BITORDER_MSBFIRST, SPI_MODE3);
L3G gyro;

uint8_t identity(Adafruit_SPIDevice &dev) {
  uint8_t header = 0x8f, id = 0;
  dev.write_then_read(&header, 1, &id, 1);
  return id;
}

void spiAxes(Adafruit_SPIDevice &dev) {
  uint8_t header = 0xe8; // Read, MS set, OUT_X_L.
  uint8_t data[6] = {};
  dev.write_then_read(&header, 1, data, sizeof(data));
  for (uint8_t i = 0; i < sizeof(data); i += 2) {
    int16_t rate = (uint16_t(data[i + 1]) << 8) | data[i];
    Serial.print(' ');
    Serial.print(rate);
  }
}

void sample(const char *tag) {
  Serial.print(tag);
  spiAxes(mode0);
  spiAxes(mode3);
  gyro.read();
  Serial.print(' '); Serial.print(gyro.g.x);
  Serial.print(' '); Serial.print(gyro.g.y);
  Serial.print(' '); Serial.println(gyro.g.z);
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  mode0.begin();
  mode3.begin();
  bool ok = gyro.init(L3G::device_4200D, L3G::sa0_high);
  Serial.print("begin ");
  Serial.print(identity(mode0)); Serial.print(' ');
  Serial.print(identity(mode3)); Serial.print(' ');
  Serial.println(ok ? gyro.readReg(L3G::WHO_AM_I) : 0);
  if (!ok) return;
  uint8_t scale[] = {L3G::CTRL_REG4, 0x10}; // ±500 dps
  uint8_t enable[] = {L3G::CTRL_REG1, 0x0f}; // Normal, XYZ, 100 Hz
  mode3.write(scale, sizeof(scale));
  mode0.write(enable, sizeof(enable));
  gyro.writeReg(L3G::CTRL_REG4, scale[1]);
  gyro.writeReg(L3G::CTRL_REG1, enable[1]);
  delay(30);
  sample("first");
  Serial.println("update");
  delay(30);
  sample("second");
  Serial.println("done");
}

void loop() {}
