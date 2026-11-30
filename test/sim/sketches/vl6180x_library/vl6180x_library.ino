// Configure the VL6180X, poll for each range, and read its result and status.
#include <Adafruit_VL6180X.h>

Adafruit_VL6180X sensor;

void sample() {
  const uint8_t range = sensor.readRange();
  Serial.print("range=");
  Serial.print(range);
  Serial.print(" status=");
  Serial.println(sensor.readRangeStatus());
}

void setup() {
  Serial.begin(115200);
  if (!sensor.begin()) { Serial.println("VL6180X missing"); return; }
  sample();
  delay(2000);
  sample();
}

void loop() { delay(10); }
