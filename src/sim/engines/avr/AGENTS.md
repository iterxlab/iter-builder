# avr/

profiles.mjs 按板卡 build.variant 投影 ADC：eightanaloginputs（Nano/Pro Mini）在 328P/328/168 档案添加 A6/A7 的 ADC6/7，保持无数字 PORT 位；standard（UNO）仍为六路。

> L2 | 父级: ../AGENTS.md

成员清单
profiles.mjs: 芯片档案（Flash、SRAM、EEPROM 容量与就绪向量、时钟源与 RSTDISBL 位、端口、定时器与比较输出脚、外设引脚、中断向量、Arduino 引脚名）；UNO、Mega、Leonardo 的差异全部是这里的数据。
eeprom.mjs: EEPROM 预置与报告；simulate 的 eeprom 参数 [{at?: 地址, data: 字节数组 | hex 字符串}] 展开成芯片容量大小的初始内容（其余 0xFF 擦除态），越界或非字节报 SIM_EEPROM_INVALID；
  结束时结果带 eeprom: {size, sha256, hex}。CLI 是 --eeprom image.bin（从地址 0 写入的原始镜像）。存储体由引擎持有，断电再上电保持；编程时间按手册 3.4 ms（片内 RC，与主频无关）。
timer.mjs: avr8js AVRTimer 的子类，只改比较匹配时刻：按手册在计数器离开 OCR 的那个定时器时钟匹配（avr8js 0.21.1 在到达 OCR 时就匹配，快速 PWM 少一个计数、OCR=0 常高、CTC 的 OCR=0 不匹配），
  写 TCNT 屏蔽下一次匹配，OCR 大于 TOP 不匹配，快速 PWM 的 OCR=TOP 由 BOTTOM 动作决定电平；读写 avr8js 内部字段，所以 avr8js 版本钉死 0.21.1。
startup.mjs: 上电复位时间：板卡 boards.txt 熔丝（低熔丝 CKSEL/SUT/CKDIV8，有 RSTDISBL 的芯片看高熔丝）按 DS40002061B §9 / Atmel 2549 §10 / Atmel 7766 §6 的起振表换成 tTOUT（5.0 V 列）+ 14 CK + 起振周期；没有熔丝、保留组合与低频晶振 unverifiable、不编造延时。引擎在这段时间里按住 CPU，世界照常走。
usb.mjs: 32U4 USB 设备控制器；扮演一台电脑打开串口（总线复位、选配置、线路参数、DTR/RTS），之后端点字节进出 serial，只回答 Arduino USB 协议栈需要的部分。
usart-tx.mjs: USART 发送器（接管 UDR 与 UCSRA 的写入）：按 ATmega328P 数据手册 §20.6 的双缓冲时序，字节在写入 / 装入时刻 + cyclesPerChar（UBRR、U2X、数据位、校验、停止位）的停止位结束时交给外设；UDRE 在 UDR 变空时置位（电平）、UDRE 为 0 时写入忽略、TXC 在一帧发完且 UDR 空时置位、写 UCSRA 不抹只读位（avr8js 0.21.1 写入即上报字节、UDRE 清零一整帧、写 UCSRA 抹掉 UDRE）。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
