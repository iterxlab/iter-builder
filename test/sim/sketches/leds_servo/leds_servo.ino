// 真实库：Adafruit NeoPixel 位翻转波形 + Arduino Servo 中断脉宽
#include <Adafruit_NeoPixel.h>
#include <Servo.h>

Adafruit_NeoPixel strip(3, 6, NEO_GRB + NEO_KHZ800);
Servo arm;

void setup() {
  strip.begin();
  strip.setPixelColor(0, strip.Color(255, 0, 0));
  strip.setPixelColor(1, strip.Color(0, 128, 0));
  strip.setPixelColor(2, strip.Color(1, 2, 3));
  strip.show();
  arm.attach(9);
  arm.write(90);
}

void loop() {}
