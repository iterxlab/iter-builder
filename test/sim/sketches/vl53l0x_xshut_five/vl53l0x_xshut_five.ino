/* Five Pololu VL53L0X 1.3.1 sensors on one bus, all shipped at 0x29, each XSHUT on its own GPIO (ESP32-S3).
 * The standard bring-up (ST DS11555 XSHUT, UM2039 VL53L0X_SetDeviceAddress): hold every XSHUT low open-drain,
 * then release one at a time, initialize it at 0x29 and move it with setAddress before releasing the next. */
#include <Wire.h>
#include <VL53L0X.h>

const uint8_t XSHUT[] = {4, 5, 6, 7, 15};
const size_t COUNT = sizeof(XSHUT);
VL53L0X sensors[COUNT];
bool ready[COUNT];

bool probe(uint8_t address) {
  Wire.beginTransmission(address);
  return Wire.endTransmission() == 0;
}

void setup() {
  Serial.begin(115200);
  for (const uint8_t pin : XSHUT) {
    digitalWrite(pin, LOW);
    pinMode(pin, OUTPUT_OPEN_DRAIN);
  }
  Wire.begin(8, 9);
  delay(3);
  Serial.print(F("held=")); Serial.println(probe(0x29));
  for (size_t i = 0; i < COUNT; ++i) {
    digitalWrite(XSHUT[i], HIGH); // Open-drain release: the module pull-up raises XSHUT.
    // DS11555: boot takes at most 1.2 ms; delay(3) waits at least 2 ms with the ESP32 tick uncertainty.
    delay(3);
    sensors[i].setTimeout(200);
    ready[i] = sensors[i].init();
    if (ready[i]) sensors[i].setAddress(0x30 + i);
    Serial.print(F("init ")); Serial.print(i);
    Serial.print(F(" ok=")); Serial.print(ready[i]);
    Serial.print(F(" new=")); Serial.print(probe(0x30 + i));
    Serial.print(F(" old=")); Serial.println(probe(0x29));
  }
  for (size_t i = 0; i < COUNT; ++i) {
    if (!ready[i]) continue;
    const uint16_t mm = sensors[i].readRangeSingleMillimeters();
    Serial.print(F("range ")); Serial.print(i);
    Serial.print(F(" addr=0x")); Serial.print(sensors[i].getAddress(), HEX);
    Serial.print(F(" mm=")); Serial.print(mm);
    Serial.print(F(" timeout=")); Serial.println(sensors[i].timeoutOccurred());
  }
  Serial.println(F("done"));
}

void loop() { delay(10); }
