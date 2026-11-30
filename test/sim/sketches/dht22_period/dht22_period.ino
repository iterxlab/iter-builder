// [INPUT]: DHT22 on GPIO4, Adafruit DHT sensor library.
// [OUTPUT]: One temperature and one humidity getter from the same sample every 2 s.
// [POS]: Firmware regression for the timestamp of a DHT device read.
// [PROTOCOL]: Keep the sample period and pin aligned with models.firmware.test.mjs.
#include <DHT.h>

DHT sensor(4, DHT22);
uint32_t lastPoll;

void poll() {
  const float temperature = sensor.readTemperature();
  lastPoll = millis();
  const float humidity = sensor.readHumidity();
  Serial.print("t="); Serial.print(temperature, 1);
  Serial.print(" h="); Serial.println(humidity, 1);
}

void setup() {
  Serial.begin(115200);
  sensor.begin();
  poll();
}

void loop() {
  if (millis() - lastPoll >= 2000) poll();
  delay(1);
}
