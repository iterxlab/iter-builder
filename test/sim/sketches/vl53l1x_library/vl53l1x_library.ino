/* SparkFun VL53L1X 1.2.12 (ST ULD): initialization, address write and continuous ranging. */
#include <Wire.h>
#include <SparkFun_VL53L1X.h>

#if defined(ARDUINO_ARCH_ESP32)
const int xshut = 10;
#else
const int xshut = 4;
#endif

SFEVL53L1X sensor;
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
  const bool held = !sensor.begin(); // The SparkFun library returns zero on success.
  const bool wrong = probe(0x2a);
  digitalWrite(xshut, HIGH);
  // DS12385 §3.6: boot duration is at most 1.2 ms after release. delay(2) does not guarantee that on ESP32:
  // Arduino-ESP32 delay(ms) is vTaskDelay(ms / portTICK_PERIOD_MS) and returns up to one 1 ms tick early.
  // delay(3) waits at least 2 ms on every core, which covers the 1.2 ms boot with the tick uncertainty.
  delay(3);
  const bool initialized = !sensor.begin();
  if (initialized) sensor.setI2CAddress(0x2a << 1); // The ULD takes an address byte.
  const bool oldAddress = probe(0x29);
  const bool newAddress = probe(0x2a);
  Serial.print(F("held=")); Serial.print(held);
  Serial.print(F(" wrong=")); Serial.print(wrong);
  Serial.print(F(" init=")); Serial.print(initialized);
  Serial.print(F(" old=")); Serial.print(oldAddress);
  Serial.print(F(" new=")); Serial.println(newAddress);
  if (!initialized) return;
  sensor.setTimingBudgetInMs(50);
  sensor.setIntermeasurementPeriod(60);
  sensor.startRanging();
  ranging = true;
}

void loop() {
  if (!ranging) { delay(1); return; }
  const unsigned long waitingSince = millis();
  while (!sensor.checkForDataReady()) {
    if (millis() - waitingSince > 200) {
      Serial.println(F("timed out"));
      ranging = false;
      return;
    }
    delay(1);
  }
  const uint16_t mm = sensor.getDistance();
  const int status = sensor.getRangeStatus();
  sensor.clearInterrupt();
  if (mm == previousMm && status == previousStatus) return;
  previousMm = mm;
  previousStatus = status;
  Serial.print(F("range=")); Serial.print(mm);
  Serial.print(F(" status=")); Serial.println(status);
}
