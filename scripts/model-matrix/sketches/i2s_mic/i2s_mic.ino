// model-matrix: arduino-esp32 ESP_I2S — examples/Record_to_WAV core calls (setPins, begin STD 16 kHz 16-bit mono, readBytes).
#include "mm_pins.h"
#include <ESP_I2S.h>
I2SClass mic;
void sample(const char *tag, int n) {
  int16_t got[4] = {0, 0, 0, 0};
  size_t bytes = mic.readBytes(reinterpret_cast<char *>(got), n * sizeof(int16_t));
  Serial.print("MM "); Serial.print(tag);
  for (int i = 0; i < n; i++) { Serial.print(' '); Serial.print(got[i]); }
  Serial.println();
  if (bytes != n * sizeof(int16_t)) { Serial.print("MM short "); Serial.println((int)bytes); }
}
void setup() {
  MM_BEGIN();
  mic.setPins(MM_G0, MM_G1, -1, MM_G2);  // bclk, ws, dout(none), din
  if (!mic.begin(I2S_MODE_STD, 16000, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO)) { MM_FAIL("begin"); return; }
  delay(20);
  sample("first", 4);
  delay(200);
  sample("second", 2);
  MM_DONE();
}
void loop() {}
