// FastLED 3.10.8 在 RISC-V 芯片上自身编不过（noexcept 声明与定义不一致，arduino-cli 同样报错）；同目录 build_opt.h 用库自带的 FL_NO_EXCEPT 覆盖绕过。其余与 fastled_strip 相同
#include <FastLED.h>

CRGB leds[3];

void setup() {
  Serial.begin(115200);
  FastLED.addLeds<WS2812B, 4, GRB>(leds, 3);
  FastLED.setBrightness(255);
  leds[0] = CRGB(10, 20, 30);
  leds[1] = CRGB(200, 0, 100);
  for (int i = 0; i < 4; i++) {
    leds[2] = CRGB(1, 2, 3 + i);
    FastLED.show();
  }
  Serial.println("shown");
}

void loop() { delay(100); }
