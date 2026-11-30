// model-matrix: arduino-esp32 ESP_I2S (I2SClass) — examples/Simple_tone core calls: setPins, begin(STD 16 kHz 16-bit mono), write.
#include "mm_pins.h"
#include <ESP_I2S.h>
I2SClass i2s;
void setup() {
  MM_BEGIN();
  i2s.setPins(MM_G0, MM_G1, MM_G2);
  if (!i2s.begin(I2S_MODE_STD, 16000, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO)) { MM_FAIL("begin"); return; }
  int16_t block[256];
  for (int i = 0; i < 256; i++) block[i] = (i & 1) ? -1200 : 1200;
  size_t n = i2s.write(reinterpret_cast<uint8_t *>(block), sizeof(block));
  Serial.print("MM written "); Serial.println(n / 2);
  delay(100);
  MM_DONE();
}
void loop() {}
