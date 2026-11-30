// 真实 ESP_I2S 库：写入固定样本到功放，从麦克风读回并打印
#include <ESP_I2S.h>

I2SClass out;
I2SClass in;

void setup() {
  Serial.begin(115200);
  out.setPins(4, 5, 6);
  if (!out.begin(I2S_MODE_STD, 16000, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO)) { Serial.println("out-fail"); return; }
  int16_t block[64];
  for (int i = 0; i < 64; i++) block[i] = i % 2 ? -1200 : 1200;
  out.write(reinterpret_cast<uint8_t *>(block), sizeof(block));
  in.setPins(7, 8, -1, 9);
  if (!in.begin(I2S_MODE_STD, 16000, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO)) { Serial.println("in-fail"); return; }
  delay(20);
  int16_t got[2] = {0, 0};
  in.readBytes(reinterpret_cast<char *>(got), sizeof(got));
  Serial.print("mic="); Serial.print(got[0]); Serial.print(","); Serial.println(got[1]);
}

void loop() { delay(100); }
