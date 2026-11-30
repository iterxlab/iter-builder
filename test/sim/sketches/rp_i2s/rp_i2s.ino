// Pico：arduino-pico I2S（PIO + DMA）输出固定样本，第二路读回外部麦克风数据
#include <I2S.h>

I2S out(OUTPUT, 10, 12);

void setup() {
  Serial1.begin(115200);
  out.setBitsPerSample(16);
  out.begin(16000);
  Serial1.println("i2s-ok");
}

void loop() {
  static int16_t v = 1000;
  out.write16(v, v);
  v = v == 1000 ? -1000 : 1000;
}
