// Adafruit LSM6DS (4.7.4) against lsm6ds3-spi and lsm6dso-spi over shared hardware SPI (SPI_MODE0)
// and lsm6ds3-spi over software bit-banged SPI, plus SPI_MODE3 WHO_AM_I verification.
#include <SPI.h>
#include <Adafruit_LSM6DS3.h>
#include <Adafruit_LSM6DSOX.h>

constexpr uint8_t CS_DS3 = 10;
constexpr uint8_t CS_DSO = 9;
constexpr int8_t SW_CS = 4;
constexpr int8_t SW_MOSI = 5;
constexpr int8_t SW_MISO = 6;
constexpr int8_t SW_SCK = 7;

Adafruit_LSM6DS3 ds3;
Adafruit_LSM6DSOX dso;
Adafruit_LSM6DS3 ds3Sw;

static uint8_t readWhoAmIMode3(uint8_t cs) {
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE3));
  digitalWrite(cs, LOW);
  SPI.transfer(0x80 | 0x0F);
  uint8_t id = SPI.transfer(0x00);
  digitalWrite(cs, HIGH);
  SPI.endTransaction();
  return id;
}

static void dump(const char *tag, Adafruit_LSM6DS &imu) {
  sensors_event_t a, g, t;
  imu.getEvent(&a, &g, &t);
  Serial.print(tag); Serial.print(' ');
  Serial.print(imu.rawAccX); Serial.print(' '); Serial.print(imu.rawAccY); Serial.print(' '); Serial.print(imu.rawAccZ); Serial.print(' ');
  Serial.print(imu.rawGyroX); Serial.print(' '); Serial.print(imu.rawGyroY); Serial.print(' '); Serial.print(imu.rawGyroZ); Serial.print(' ');
  Serial.print(imu.rawTemp); Serial.print(' ');
  Serial.print(a.acceleration.x, 4); Serial.print(' '); Serial.print(g.gyro.z, 5); Serial.print(' '); Serial.println(t.temperature, 4);
}

void setup() {
  Serial.begin(115200);
  pinMode(CS_DS3, OUTPUT); digitalWrite(CS_DS3, HIGH);
  pinMode(CS_DSO, OUTPUT); digitalWrite(CS_DSO, HIGH);
  bool ok3 = ds3.begin_SPI(CS_DS3);
  bool oko = dso.begin_SPI(CS_DSO);
  bool okSw = ds3Sw.begin_SPI(SW_CS, SW_SCK, SW_MISO, SW_MOSI);
  uint8_t id3m3 = readWhoAmIMode3(CS_DS3);
  uint8_t idom3 = readWhoAmIMode3(CS_DSO);
  Serial.print("begin "); Serial.print(ok3); Serial.print(' '); Serial.print(oko);
  Serial.print(' '); Serial.print(okSw); Serial.print(' '); Serial.print(id3m3);
  Serial.print(' '); Serial.println(idom3);
  delay(50);
  dump("ds3_1", ds3);
  dump("dso_1", dso);
  dump("sw3_1", ds3Sw);
  ds3.setAccelRange(LSM6DS_ACCEL_RANGE_16_G);
  ds3.setGyroRange(LSM6DS_GYRO_RANGE_125_DPS);
  dso.setAccelRange(LSM6DS_ACCEL_RANGE_16_G);
  dso.setGyroRange(LSM6DS_GYRO_RANGE_125_DPS);
  ds3Sw.setAccelRange(LSM6DS_ACCEL_RANGE_16_G);
  ds3Sw.setGyroRange(LSM6DS_GYRO_RANGE_125_DPS);
  Serial.println("ready1");
  delay(50);
  dump("ds3_2", ds3);
  dump("dso_2", dso);
  dump("sw3_2", ds3Sw);
  Serial.println("W1B done");
}

void loop() {}
