# firmware/

> L2 | 父级: ../AGENTS.md

成员清单
iterb_text_hooks.h: 家族无关的屏上文字接管；Adafruit_GFX::write/fillRect/fillScreen、Adafruit_SPITFT::fillRect、Adafruit_SSD1306 begin/display/clearDisplay、U8g2 DrawGlyph/DrawStr/DrawUTF8 及 X2、DrawBox、ClearBuffer/FirstPage/NextPage/SendBuffer/UpdateDisplay(Area) 的 __wrap_*，执行原函数后发 [ ] C Y K X 帧。

架构决策
- 包含方先定义 CHUNK_BYTES 与 Frame（u8/u16/u32/bytes 链式写入，析构时整帧送达），送达方式归各家族：ESP32 族替身走 UART0 行协议，RP2040 替身走 BKPT 0x5A；主机侧两条通道还原出的字节相同，由 world/text-frames.mjs 同一张表解码。
- 图形库头文件用 __has_include 探测（替身与 sketch 共用 include 路径），没用这些库的固件不编译对应段；--wrap 清单在各家族的 variant.mjs，修饰名在 ARM、Xtensa、RISC-V 上相同。
- Adafruit_GFX 的字号与字体是 protected 成员，经派生类成员指针读取，需要 GFX ≥ 1.6（textsize_x/textsize_y）。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
