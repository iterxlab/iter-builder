// XIAO RP2040：丝印名引脚（D6=GP0、D4=GP6、D5=GP7），Wire 用板卡默认的 I2C1；D1 接 NeoPixel，D0 读 ADC
#include <Adafruit_NeoPixel.h>
#include <Wire.h>

Adafruit_NeoPixel strip(1, D1, NEO_GRB + NEO_KHZ800);

void setup() {
  Serial1.begin(115200);
  Wire.begin();
  Wire.beginTransmission(0x68); Wire.write(0x75); Wire.endTransmission(false);
  Wire.requestFrom(0x68, 1);
  Serial1.print("who="); Serial1.println(Wire.read(), HEX);
  analogReadResolution(12);
  Serial1.print("adc="); Serial1.println(analogRead(D0));
  strip.begin();
  strip.setPixelColor(0, strip.Color(10, 20, 30));
  strip.show();
  Serial1.println("ready");
}

void loop() {}
