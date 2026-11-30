# rp2040/

> L2 | 父级: ../AGENTS.md

成员清单
variant.mjs: 仿真构建变体 rp2040SimVariant(arch)（只对 rp2040 架构，即 arduino-pico）：extraSources 编入替身，--wrap 清单 RP2040_WRAPPED 含 Adafruit GFX/SSD1306 与 U8g2 的文字入口和 pico-sdk 的 panic；RP2040_TEXT_BREAK = 0x5A。
firmware/rp2040_shim.cpp: RP2040 替身；定义 BKPT 通道的 Frame（r0 = 帧首、r1 = 字节数），包含 ../../firmware/iterb_text_hooks.h；__wrap_panic 先把格式化消息作为 '!' 帧报给主机再调用原 panic（arduino-pico 的引脚配错等 panic 文字默认不进 Serial，固件看起来只是停了）。

架构决策
- 外设由 rp2040js 的芯片模型真实承载（GPIO、I2C、SPI、UART、ADC、PIO），不需要 HAL 替身；替身只补芯片看不见的库级事实（屏上文字）。
- 通道选 BKPT：一条指令、同步、不占外设；rp2040js 在执行 BKPT 时 PC 已越过它，主机读完内存固件接着跑，固件时间不变，括号与真实总线流量严格按指令顺序交错。真机上没有调试器时 BKPT 进 HardFault，所以只在接电路的仿真变体里链接。
- TFT_eSPI 不接管（它的接管依赖 ESP 替身的构造函数技巧与 Xtensa/RISC-V 的修饰名）；链接审计按 rp2040 家族把它写进 text.blind。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
