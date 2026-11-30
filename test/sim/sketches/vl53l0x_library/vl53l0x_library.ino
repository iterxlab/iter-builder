/* Pololu VL53L0X 1.3.1: initialization (including banked NVM and reference calibration), address and timed ranging. */
#include <Wire.h>
#include <VL53L0X.h>

#if defined(ARDUINO_ARCH_ESP32)
const int xshut = 10;
#else
const int xshut = 4;
#endif

VL53L0X sensor;
bool ranging = false;
uint16_t previousMm = 0xffff;
int previousStatus = -1;

bool probe(uint8_t address) {
  Wire.beginTransmission(address);
  return Wire.endTransmission() == 0;
}

void setup() {
  Serial.begin(115200);
#if defined(ARDUINO_ARCH_ESP32)
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  pinMode(xshut, OUTPUT);
  digitalWrite(xshut, LOW);
  sensor.setTimeout(200);
  const bool held = sensor.init();
  const bool wrong = probe(0x2a);
  digitalWrite(xshut, HIGH);
  // DS11555 §3.9: boot duration is at most 1.2 ms after release. delay(2) does not guarantee that on ESP32:
  // Arduino-ESP32 delay(ms) is vTaskDelay(ms / portTICK_PERIOD_MS) and returns up to one 1 ms tick early.
  // delay(3) waits at least 2 ms on every core, which covers the 1.2 ms boot with the tick uncertainty.
  delay(3);
  const bool initialized = sensor.init();
  if (initialized) sensor.setAddress(0x2a);
  const bool oldAddress = probe(0x29);
  const bool newAddress = probe(0x2a);
  Serial.print(F("held=")); Serial.print(held);
  Serial.print(F(" wrong=")); Serial.print(wrong);
  Serial.print(F(" init=")); Serial.print(initialized);
  Serial.print(F(" old=")); Serial.print(oldAddress);
  Serial.print(F(" new=")); Serial.println(newAddress);
  if (!initialized) return;
  sensor.startContinuous(60);
  ranging = true;
}

void loop() {
  if (!ranging) { delay(1); return; }
  const uint16_t mm = sensor.readRangeContinuousMillimeters();
  if (sensor.timeoutOccurred()) {
    Serial.println(F("timed out"));
    ranging = false;
    return;
  }
  // Pololu returns the distance word only. ST's raw device status is in bits 6:3.
  const int rawStatus = (sensor.readReg(VL53L0X::RESULT_RANGE_STATUS) & 0x78) >> 3;
  if (mm == previousMm && rawStatus == previousStatus) return;
  previousMm = mm;
  previousStatus = rawStatus;
  Serial.print(F("range=")); Serial.print(mm);
  Serial.print(F(" rawStatus=")); Serial.println(rawStatus);
}
