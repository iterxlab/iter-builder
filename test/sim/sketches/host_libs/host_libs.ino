// 额外库目录与构建属性透传：IterbExtra 只在调用方给的 libraries 目录里，HOST_FLAG 只来自 build.extra_flags
#include <IterbExtra.h>
void setup() { Serial.begin(115200); Serial.print("extra="); Serial.println(iterbExtra()); Serial.print("flag="); Serial.println(HOST_FLAG); }
void loop() {}
