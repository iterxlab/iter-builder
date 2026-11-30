// Adafruit MPL3115A2 Library 2.1.2 against the mpl3115a2 descriptor device (scripts/descriptor-pipeline step 3):
// begin() (WHO_AM_I, RST, OS128 + ALT, PT_DATA_CFG), one-shot getPressure() / getTemperature() / getAltitude(),
// a new scenario after "ready1", then setSeaPressure(1020 hPa) for the altitude reference.
#include <Wire.h>
#include <Adafruit_MPL3115A2.h>

Adafruit_MPL3115A2 baro;

void setup() {
  Serial.begin(115200);
  Serial.print("begin "); Serial.println(baro.begin());
  Serial.print("p1 "); Serial.println(baro.getPressure(), 4);
  Serial.print("t1 "); Serial.println(baro.getTemperature(), 4);
  Serial.println("ready1");
  delay(20);
  Serial.print("p2 "); Serial.println(baro.getPressure(), 4);
  Serial.print("t2 "); Serial.println(baro.getTemperature(), 4);
  Serial.print("a1 "); Serial.println(baro.getAltitude(), 4);
  baro.setSeaPressure(1020.0);
  Serial.print("a2 "); Serial.println(baro.getAltitude(), 4);
  Serial.println("DP done");
}

void loop() {}
