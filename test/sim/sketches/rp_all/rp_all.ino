// Pico：Wire 寄存器读写、硬件 SPI 字节、ADC、GPIO 输入上拉、PIO 驱动的 NeoPixel
#include <Adafruit_NeoPixel.h>
#include <SPI.h>
#include <Wire.h>

Adafruit_NeoPixel strip(2, 15, NEO_GRB + NEO_KHZ800);

void setup() {
  Serial1.begin(115200);
  pinMode(14, INPUT_PULLUP);
  pinMode(25, OUTPUT);
  Wire.setSDA(4); Wire.setSCL(5); Wire.begin();
  Wire.beginTransmission(0x68); Wire.write(0x75); Wire.endTransmission(false);
  Wire.requestFrom(0x68, 1);
  Serial1.print("who="); Serial1.println(Wire.read(), HEX);
  Wire.beginTransmission(0x20);
  Serial1.print("ack20="); Serial1.println(Wire.endTransmission());
  SPI.setTX(19); SPI.setSCK(18); SPI.begin();
  pinMode(17, OUTPUT); pinMode(16, OUTPUT); digitalWrite(17, HIGH);
  analogReadResolution(12);
  strip.begin();
  strip.setPixelColor(0, strip.Color(10, 20, 30));
  strip.setPixelColor(1, strip.Color(200, 0, 100));
  strip.show();
  Serial1.print("adc="); Serial1.println(analogRead(26));
  Serial1.println("ready");
}

void loop() { digitalWrite(25, digitalRead(14) == LOW ? HIGH : LOW); }
