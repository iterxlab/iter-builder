// Pico：arduino-pico I2S 输入（PIO + DMA）从外部麦克风读样本并打到串口；麦克风只能经 BCLK/WS 边沿移出数据
#include <I2S.h>

I2S mic(INPUT, 10, 12);

void setup() {
  Serial1.begin(115200);
  mic.setBitsPerSample(16);
  if (!mic.begin(16000)) { Serial1.println("mic-fail"); return; }
  Serial1.println("mic-ok");
}

void loop() {
  static int reported = 0;
  if (reported >= 20) return;
  int16_t l = 0, r = 0;
  mic.read16(&l, &r);
  if (l == 0) return;
  Serial1.print("l="); Serial1.println(l);
  reported++;
}
