// 全局构造函数里用 float（调度器启动之前），与 AccelStepper / LM75 派生库的全局对象同一写法。
// 实物（ESP32-S3、C3）照常运行；esp-emu 1.0.0 的 S3 把 CPENABLE 复位成 0，第一条 FPU 指令触发协处理器异常（模拟器缺口）。
#include <Arduino.h>

volatile float seed = 3.0f;
struct Scale {
  float inverse;
  Scale() { inverse = 1.0f / (seed * seed); }
};
Scale scale;

void setup() {
  Serial.begin(115200);
  Serial.printf("float-ctor %d\n", (int)(scale.inverse * 9000.0f + 0.5f));
}

void loop() { delay(100); }
