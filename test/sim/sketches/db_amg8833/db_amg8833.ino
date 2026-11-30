// SparkFun GridEYE AMG88 1.0.2 against the amg8833 descriptor device (scripts/descriptor-pipeline step 3): 10 FPS frames,
// pixel temperatures (12-bit two's complement, 0.25 C) and the thermistor (0.0625 C); 1 FPS after setFramerate1FPS().
// The library decodes the thermistor as two's complement although the datasheet gives sign + magnitude, so only positive thermistor values are used.
#include <Wire.h>
#include <SparkFun_GridEYE_Arduino_Library.h>

GridEYE eye;

void ready(int n) { Serial.print("ready"); Serial.println(n); delay(20); }
void show(const char *tag) {
  Serial.print(tag);
  const int pick[4] = {0, 7, 27, 63};
  for (int k = 0; k < 4; k++) { int i = pick[k]; Serial.print(' '); Serial.print(eye.getPixelTemperature(i), 2); }
  Serial.print(' '); Serial.println(eye.getDeviceTemperature(), 4);
}

void setup() {
  Serial.begin(115200);
#ifdef ARDUINO_ARCH_ESP32
  Wire.begin(8, 9);
#else
  Wire.begin();
#endif
  delay(60);
  eye.begin(0x69);
  Wire.beginTransmission(0x68); Serial.print("begin "); Serial.print(1); Serial.print(' '); Serial.println(Wire.endTransmission() == 0);
  Serial.print("fps "); Serial.println(eye.isFramerate10FPS());
  delay(150);
  show("m1");
  ready(1);
  delay(120);
  show("m2");
  eye.setFramerate1FPS();
  Serial.print("fps1 "); Serial.println(eye.isFramerate10FPS());
  Serial.println("DP done");
}
void loop() {}
