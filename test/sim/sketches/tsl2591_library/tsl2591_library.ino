// Read both TSL2591 channels at the model's reference gain and integration time.
#include <Adafruit_TSL2591.h>

Adafruit_TSL2591 sensor;

void sample() {
  const uint32_t raw = sensor.getFullLuminosity();
  Serial.print("full=");
  Serial.print(uint16_t(raw));
  Serial.print(" ir=");
  Serial.println(raw >> 16);
}

void setup() {
  Serial.begin(115200);
  if (!sensor.begin()) { Serial.println("TSL2591 missing"); return; }
  sensor.setGain(TSL2591_GAIN_HIGH);
  sensor.setTiming(TSL2591_INTEGRATIONTIME_100MS);
  sample();
  delay(2000);
  sample();
}

void loop() { delay(10); }
