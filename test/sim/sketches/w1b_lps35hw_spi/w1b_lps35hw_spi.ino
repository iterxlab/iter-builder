// Adafruit LPS35HW (1.0.6) against the lps35hw-spi descriptor device over both hardware SPI and
// software bit-banged SPI (SPI_MODE0), plus SPI_MODE3 WHO_AM_I verification.
#include <SPI.h>
#include <Adafruit_LPS35HW.h>

constexpr uint8_t HW_CS = 10;
constexpr int8_t SW_CS = 4;
constexpr int8_t SW_MOSI = 5;
constexpr int8_t SW_MISO = 6;
constexpr int8_t SW_SCK = 7;

Adafruit_LPS35HW lpsHw;
Adafruit_LPS35HW lpsSw;

static uint8_t readWhoAmIMode3(uint8_t cs) {
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE3));
  digitalWrite(cs, LOW);
  SPI.transfer(0x80 | 0x0F);
  uint8_t id = SPI.transfer(0x00);
  digitalWrite(cs, HIGH);
  SPI.endTransaction();
  return id;
}

static void show(const char *tag, Adafruit_LPS35HW &dev) {
  float t = dev.readTemperature();
  float p = dev.readPressure();
  Serial.print(tag); Serial.print(' '); Serial.print(p, 5); Serial.print(' '); Serial.println(t, 3);
}

void setup() {
  Serial.begin(115200);
  bool okHw = lpsHw.begin_SPI(HW_CS);
  bool okSw = lpsSw.begin_SPI(SW_CS, SW_SCK, SW_MISO, SW_MOSI);
  uint8_t idM3 = readWhoAmIMode3(HW_CS);
  Serial.print("begin "); Serial.print(okHw); Serial.print(' '); Serial.print(okSw);
  Serial.print(' '); Serial.println(idM3);
  delay(200);
  show("hw1", lpsHw);
  show("sw1", lpsSw);
  Serial.println("ready1");
  delay(300);
  show("hw2", lpsHw);
  show("sw2", lpsSw);
  Serial.println("W1B done");
}

void loop() {}
