// ESP32-C3：在 Serial.begin() 之前先读一次引脚（一次需要主机回复的调用），打印一行，然后崩溃（写非法地址）。
// 崩溃后的 panic 文字必须原样出现一次。替身曾在第一次主机调用时自己安装 UART0 驱动，sketch 的 Serial.begin() 只好把它卸掉重装；
// UART0 驱动被重装过之后，这个模拟器里的 panic 文字会成两份、逐段交错（PPanianic hac handlndler …），崩溃日志没法读。
#include <Arduino.h>

void setup() {
  pinMode(4, INPUT_PULLUP);
  int level = digitalRead(4);
  Serial.begin(115200);
  Serial.printf("before-crash %d\n", level);
  delay(20);
  volatile int *nowhere = (volatile int *)4;
  *nowhere = 1;
  Serial.println("after-crash");
}

void loop() { delay(100); }
