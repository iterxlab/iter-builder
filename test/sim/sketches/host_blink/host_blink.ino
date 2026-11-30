// 只有板载 LED 的 Blink：外设世界里没有任何设备，靠 MCU 引脚观测（pin 事件、引脚断言、探针）验证
void setup() { pinMode(LED_BUILTIN, OUTPUT); }
void loop() { digitalWrite(LED_BUILTIN, HIGH); delay(500); digitalWrite(LED_BUILTIN, LOW); delay(500); }
