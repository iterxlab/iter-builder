// 真实 FastLED：经典 ESP32 / S3 走 IDF RMT 发送 API，由固件替身接管并展开成边沿；连续四帧不加 delay，验证帧与帧不串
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
