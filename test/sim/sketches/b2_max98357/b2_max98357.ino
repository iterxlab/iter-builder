// B2 max98357a: ESP_I2S (arduino-esp32 core) streams 16-bit stereo frames to a MAX98357A whose SD_MODE is on GPIO7.
// 32 frames while SD_MODE is low (shutdown: on the bus, not played), then SD_MODE high, 10 ms (> tON 7.5 ms max), 32 more frames.
#include <ESP_I2S.h>

I2SClass out;

static void block(int16_t left, int16_t right) {
  int16_t frames[64];
  for (int i = 0; i < 64; i += 2) { frames[i] = left; frames[i + 1] = right; }
  out.write(reinterpret_cast<uint8_t *>(frames), sizeof(frames));
}

void setup() {
  Serial.begin(115200);
  pinMode(7, OUTPUT);
  digitalWrite(7, LOW);
  out.setPins(4, 5, 6);
  if (!out.begin(I2S_MODE_STD, 22050, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO)) { Serial.println("i2s-fail"); return; }
  block(3000, -100);
  delay(5);
  digitalWrite(7, HIGH);
  delay(10);
  block(1200, -2500);
  Serial.println("max98357 done");
}

void loop() { delay(100); }
