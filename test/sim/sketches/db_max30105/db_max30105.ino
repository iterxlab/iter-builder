// SparkFun MAX3010x 1.1.2 against the max30105 device: begin() checks PART_ID 0x15, setup(ledMode 3) enables red/IR/green slots
// (SLOT1..3 = 1, 2, 3, LED3_PA at 0x0E), 18-bit samples at 411 us; the host pushes known 18-bit codes after "ready1" and the sketch
// reads them back from the FIFO as red/IR/green triplets (9 bytes per sample).
#include <Wire.h>
#include "MAX30105.h"

MAX30105 sensor;

void setup() {
  Serial.begin(115200);
  Serial.print("begin "); Serial.println(sensor.begin(Wire, I2C_SPEED_FAST));
  sensor.setup(0x1F, 1, 3, 100, 411, 16384);
  Serial.print("id "); Serial.println(sensor.readPartID());
  sensor.clearFIFO();
  Serial.println("ready1"); delay(5); sensor.clearFIFO();
  int got = 0; uint32_t t0 = millis();
  while (got < 2 && millis() - t0 < 500) {
    sensor.check();
    while (sensor.available() && got < 2) {
      sensor.nextSample();  // check() stores at ++head, getFIFO*() reads at tail: advance first
      Serial.print("s"); Serial.print(got); Serial.print(' ');
      Serial.print(sensor.getFIFORed()); Serial.print(' '); Serial.print(sensor.getFIFOIR()); Serial.print(' '); Serial.println(sensor.getFIFOGreen());
      got++;
    }
  }
  Serial.println("DP done");
}
void loop() {}
