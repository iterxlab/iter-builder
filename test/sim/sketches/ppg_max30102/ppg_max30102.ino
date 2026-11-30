// SparkFun MAX3010x 库读 MAX30102：begin()、默认 setup()、IR/Red 样本、心跳检测（heartRate.h）、片上温度
#include <Wire.h>
#include "MAX30105.h"
#include "heartRate.h"

MAX30105 sensor;
long lastBeat = 0;
int samples = 0;

void setup() {
  Serial.begin(115200);
  if (!sensor.begin(Wire, I2C_SPEED_FAST)) { Serial.println("no-sensor"); while (1) {} }
  Serial.println("sensor-ok");
  sensor.setup();
  sensor.setPulseAmplitudeRed(0x0A);
  sensor.setPulseAmplitudeGreen(0);
  Serial.print("temp=");
  Serial.println(sensor.readTemperature());
}

void loop() {
  long ir = sensor.getIR();
  if (++samples == 50) {
    Serial.print("ir=");
    Serial.print(ir);
    Serial.print(" red=");
    Serial.println(sensor.getRed());
  }
  if (checkForBeat(ir)) {
    long now = millis();
    long delta = now - lastBeat;
    lastBeat = now;
    float bpm = 60 / (delta / 1000.0);
    if (bpm > 20 && bpm < 255) {
      Serial.print("beat bpm=");
      Serial.println(bpm);
    }
  }
}
