// [INPUT]: STM32duino Wire; two VL53L0X sensors with independent open-drain XSHUT pins.
// [OUTPUT]: Move each sensor from 0x29, then probe after one-, two- and three-byte reads.
// [POS]: Regression fixture for the Renode I2C bridge, used by tof.firmware.test.mjs.
// [PROTOCOL]: Keep the serial results aligned with the firmware regression.
#include <Wire.h>

constexpr uint8_t DEFAULT_ADDRESS = 0x29;
const uint32_t XSHUT[] = {PB0, PB1};

uint8_t moveSensor(uint8_t address) {
  Wire.beginTransmission(DEFAULT_ADDRESS);
  Wire.write(0x8A);
  Wire.write(address);
  return Wire.endTransmission();
}

uint32_t modelId(uint8_t address, uint8_t count) {
  Wire.beginTransmission(address);
  Wire.write(0xC0);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(address, count) != count) return UINT32_MAX;
  uint32_t result = 0;
  while (Wire.available()) result = (result << 8) | Wire.read();
  return result;
}

uint8_t probe(uint8_t address) {
  Wire.beginTransmission(address);
  return Wire.endTransmission();
}

void setup() {
  Serial.begin(115200);
  for (const uint32_t pin : XSHUT) {
    pinMode(pin, OUTPUT_OPEN_DRAIN);
    digitalWrite(pin, HIGH);
  }
  for (const uint32_t pin : XSHUT) digitalWrite(pin, LOW);
  Wire.begin();
  for (uint8_t i = 0; i < 2; ++i) {
    digitalWrite(XSHUT[i], HIGH);
    delay(3);
    Serial.print("move"); Serial.print(i); Serial.print('=');
    Serial.println(moveSensor(0x30 + i));
  }
  Serial.print("model30="); Serial.println(modelId(0x30, 1), HEX);
  Serial.print("old="); Serial.println(probe(DEFAULT_ADDRESS));
  Serial.print("pair31="); Serial.println(modelId(0x31, 2), HEX);
  Serial.print("empty="); Serial.println(probe(0x20));
  Serial.print("triple30="); Serial.println(modelId(0x30, 3), HEX);
  Serial.print("present="); Serial.println(probe(0x31));
  Serial.println("done");
}

void loop() {}
