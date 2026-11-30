// 真实库：LedControl 走 shiftOut 位翻转，两片级联，分别写不同的行并设亮度
#include <LedControl.h>

LedControl lc(11, 13, 10, 2);

void setup() {
  for (int i = 0; i < 2; i++) {
    lc.shutdown(i, false);
    lc.setIntensity(i, 3 + i);
    lc.clearDisplay(i);
  }
  lc.setRow(0, 0, 0b10101010);
  lc.setRow(1, 7, 0b00001111);
}

void loop() {}
