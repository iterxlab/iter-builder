# firmware/

ADC（2026-11-25）：只在经典 ESP32（QEMU，CONFIG_IDF_TARGET_ESP32）接管：先用固定 SDK 的 adc_oneshot_io_to_channel 核对 GPIO，ADC2 用 SDK 实际的 Wi-Fi 软件锁，拒绝时按 Arduino 读值约定返回 0 并发 A 拒绝帧。esp-emu 芯片上 analogRead / analogReadMilliVolts / 分辨率 / 衰减原样转调核心（__real_），电压由主机写在模拟器焊盘上（../pad-analog.mjs），IDF 驱动与 Arduino 读到同一个值；C3 ADC2、S3 ADC2 的警告改由主机在接线时静态判断（../adc.mjs 的 wired）。

> L2 | 父级: ../AGENTS.md

2026-11-25：esp-emu 1.2.0。C3 只配定时唤醒、入口不返回的深睡由模拟器自己完成：z 帧多一字节 mayReturn（esp_deep_sleep_try* 为 1），主机回 [0] 时这里走 IDF 原实现真的入睡，唤醒后 b 帧回 0、包装全部转给 IDF。
  RTC 段搬运与唤醒事实包装（FIXME）只剩 S3/C5/C6/H2/P4、C3 的深睡 GPIO 唤醒与 esp_deep_sleep_try*。

2026-11-26：浅睡。接管 esp_light_sleep_start 与浅睡专用唤醒源的配置（esp_sleep_enable_gpio_wakeup / _uart_ / _wifi_ / _wifi_beacon_ / _bt_ / _usb_ 及 disable，esp_sleep_disable_wakeup_source 一并清掉）：入口发 l 帧等回复，回 [0] 走 IDF 原实现真的浅睡，返回后发 e 帧；
  主机不回复时运行已停在这一刻。浅睡返回之后唤醒原因的包装转给 IDF（lightSlept：主机接管的深睡唤醒那次启动里也一样，复位原因仍是深睡）。FIXME（上游缺口）与触发条件在 esp32_shim.cpp 的“浅睡”段：只有 C3 的定时唤醒原生。

2026-11-20：固件软 AP 的数据面（虚拟手机 wifi-client）。esp-emu 1.1.0（1.2.0 相同）的内建客户端会在固件开软 AP 时真加入（认证、关联、WPA2 四次握手对固件的认证者），但 WASM 版没有把这条链路上的数据帧交给主机（wifi_tx_drain / wifi_rx_push 只走模拟器自己的软 AP，NAT 报 the guest has sent no frame yet，客户端也不做 DHCP，实测固件收不到 DISCOVER）。
  FIXME（第三方缺口，临时缓解）：替身经 --wrap 接管 esp_netif Wi-Fi 胶水层跨目标文件调用的 esp_wifi_internal_reg_rxcb（记下 AP 接收回调、起轮询任务 iterb-apnet）、esp_wifi_internal_tx / _tx_by_ref（原样照发，发给握手完成站点或组播的抄一份为 n 帧）、esp_wifi_internal_free_rx_buffer（认出替身分配的接收缓冲自己释放）；主机的帧（m 帧）只收源 MAC 在 AP_STACONNECTED 之后、AP_STADISCONNECTED 之前的站点，没有虚拟手机时第一次轮询回 0、任务退出。上游给出客户端链路的帧后删掉这一段。

成员清单
esp32_shim.cpp: ESP32 族替身；--wrap 接管 GPIO、LEDC、RMT、ADC、I2C、SPI、I2S、UART1/2 的 Arduino HAL（UART1/2 发送侧在替身里按同一虚拟时钟推算线上时刻：write 在未发完的字节超过 FIFO + 发送环形缓冲时让出等待，flush 忙等到最后一个停止位，flush(false) 再丢掉已收到未读的字节），IDF RMT 发送 API（driver/rmt_tx.h，FastLED 走这里），pulseIn/pulseInLong，Adafruit DHT 库的读取入口与 OneWire 库的公开方法（begin 记引脚，reset/write/read/位/select/skip/search 在主机有 ds18b20 时改走 o 帧逻辑时隙，search 按 Maxim AN187 重写；修饰名在 ../variant.mjs），屏上文字（Adafruit GFX/SSD1306 与 U8g2 的接管包含自 ../../firmware/iterb_text_hooks.h，帧经本替身的 Frame 走 UART0；TFT_eSPI 构造函数 C1 与 fillScreen 在本文件），射频事实（只在固件用了 Arduino WiFi 库时编译：esp_wifi_set_config 的凭据，esp_event_loop_create_default 之后挂在默认事件循环上的 WIFI_EVENT/IP_EVENT 观察者，调用本身原样穿透），启动事实（setup() 入口报到，Z 帧），硬件随机数（esp_random / esp_fill_random / hal_random 换成由种子决定的 SplitMix64 序列，setup() 入口用 r 帧取本次启动的种子），以及经典 ESP32/S3/C3 的 BLE VHCI 层；C5/C6/H2 的蓝牙调用原样穿透，由链接审计在启动前拦下。新版 I2S 的实现（iterb_i2s_*）在这里，IDF 入口的 __wrap_ 在 esp32_shim_i2s.cpp。等回复时认主机的分段暂停符 '+'（回一个 '+' 帧再读下一段）。等回复时 FIFO 空着，RISC-V 芯片停在 WFI，由 UART0 的 FIFO 满中断唤醒；为此接管 UART0 中断源的分配（esp_intr_alloc / esp_intr_alloc_intrstatus / esp_intr_free，驱动的处理函数经替身的分发函数转调）。生命周期（深睡入口与唤醒源包装、RTC 段 y/j 帧、睡眠请求 z 帧、IDF CORE 阶段的唤醒询问 b 帧、唤醒原因 / 复位原因包装、gpio_hold_en 等的 k 帧、Arduino panic 钩子的 ! 帧，见下）。
esp32_shim_i2s.cpp: 按需链接单元（build 的 onDemandSources，归档进 extras/on-demand.a）：新版 I2S 驱动入口（i2s_new_channel、init_std_mode、enable/disable、del_channel、write/read）的 __wrap_，全部转给 esp32_shim.cpp 的实现（通道配置、DMA 环大小、enable 状态与 timeout 都传过去）；只在固件引用了新版 I2S 驱动时链进来。

架构决策
- 独立翻译单元，用户宏与类型进不来；只在 iterb sim --circuit 的仿真变体里链接，设备构建不受影响。
- 空闲时不替固件做任何事：IDF 的空闲任务照常 WAITI / WFI（两个核都可以），esp-emu 1.1.0 的 run_until 把等待停在主机请求的周期上（espressif/esp-emulator#50）。
  2026-11-15～11-17 曾有的空闲快进闹钟（空闲回调 hostAlarmIdle、RAM 信箱 HostMailbox 与 m 帧、__wrap_vTaskSwitchContext 计数、发帧计数）随 1.1.0 删除。
- 链接时排在 sketch 的目标文件之前（build 的 extraSources 约定）：数据段按链接顺序排布，替身夹在 sketch 与库之间时，库里越界一格的读写碰到的是替身的变量。
  ESP32Servo 3.2.1 的 MCPWM 路径读 timerCount[-1] 当循环上界，那时读到的是替身的 callLock（第一次需要回复的调用后是堆指针），attach 空转约 10 亿次；设备构建里那个位置是 sketch 自己的变量。
  排在最前，sketch → 库 → core 的先后与相邻关系和设备构建相同，这类越界读到的是同一个变量（链进 Adafruit GFX 时读到 SPI.paramLock 而卡住，与实物一致，照旧）。
- 接管入口在不在固件里，不能改变固件对“某个驱动链没链进来”的判断：旧版 I2S 驱动（driver/i2s.h）的启动检查 check_i2s_driver_conflict 弱引用 i2s_del_channel，有定义就判“新旧驱动冲突”并 abort()；
  --wrap 把弱引用也换成 __wrap_i2s_del_channel，它以前在总是链接的替身主体里，只用旧版驱动的固件在仿真里 setup() 之前就 abort，设备构建却照常运行。
  新版 I2S 的 __wrap_ 因此放在按需链接单元 esp32_shim_i2s.cpp：归档成员只被强引用取出，与设备构建里 IDF 的 i2s_common.o 同一个条件；状态与实现留在主体，数据段排布不变。
  IDF 3.3.12 预编译库（ESP32/C3/S3）里被 --wrap 的符号只有 i2s_del_channel 被这样弱引用（其余冲突检查弱引用的 rmt_acquire_group_handle、gptimer_new_timer 等没有被接管）。
- 主机回复超过接收 FIFO（128 字节）时分段（QEMU：Windows 标准输入在 FIFO 满时丢字节）：段尾的 '+' 表示这一段已读完，替身回一个 '+' 帧，主机才写下一段；static_assert 对照 SOC_UART_FIFO_LEN。esp-emu 不分段，回复与以前逐字节相同。
- 模拟器没有的外设完全接管，不引用原驱动。绕开这些接口的库（TFT_eSPI 写寄存器、spi_device_*、旧版 driver/i2s.h）收不到数据；已知的由 ../link-audit.mjs 启动前报出。
- 等主机回复从不阻塞任务：直接读 UART0 接收 FIFO 到超时（esp_timer 计时），所以调度器未启动 / 被挂起（全局构造函数里的 digitalRead 等）时同样拿得到回复；那时阻塞会让 FreeRTOS 在 vListInsert 里死循环。holdUntil 也只在能让出 CPU 时才睡，否则原地等。
  FIFO 空着时 RISC-V 芯片（C3/C5/C6/H2/P4）停在 WFI，由 UART0 的 FIFO 满中断（阈值 1，只在停下等的那一段开着，替身的“唤醒”）在回复字节到达时唤醒，esp-emu 1.1.0 的 run_until 把等待快进到唤醒：
  以前这里是“读计时器、查 FIFO”的忙等，接电路的固件醒着的时间九成在它上面（贪吃蛇 5 s 虚拟时间里 4.6 s）。打开唤醒、查 FIFO、WFI、关掉唤醒全程关着全局中断（WFI 在全局中断关着时遇到挂起的已使能中断照样返回），
  回复的中断不进处理函数，也不会错过唤醒。能停下等：在 Call 里、不在中断里、没关中断（xPortCanYield）、调度器已启动——超时靠本核的 tick 保证醒得来，离超时不到一个 tick 时改回原地查，失败时刻不变；调度器启动前没有 tick，照旧原地查。
  停下等不能让一次主机调用在固件里变长（回复到达 → 回到调用者的周期数；以前每读一个字节读一次计时器，现在只在 FIFO 空着时读，原地查也因此变短）：
  Xtensa（S3、经典 ESP32 / QEMU）不停——WAITI 只被它会接受的中断唤醒，醒来就进了中断处理，IDF 1 级中断的进出约 270 周期，比原地查出回复的全部开销还多（S3 装驱动实测 838 → 1317 周期）；
  原地查（Xtensa、多核装了驱动、调度器启动前）每查 64 次 FIFO 才读一次计时器判超时：S3 上 esp_timer_get_time 是计时器触发-等待-读两半再做 64 位除法，原地查的周期里约八成花在它上面，模拟器执行这些指令比查 FIFO 贵（2026-11-19 实测 S3 忙型固件墙钟约少一成，串口与断言不变，事件时刻移动不超过约 3 个网格点）；回复照样在下一次查 FIFO 时读到，超时最多晚 64 次查询。
  2026-11-26 实测（esp-emu 1.2.0，C3 贪吃蛇，单步核对 PC）：等回复时 CPU 确实停在 waitRxByte 的 wfi 上，这段快进的等待（每批约 2500~2700 周期）只花约 2.5 us 墙钟；批后 PC“九成在 readRxByte”是按函数名归类把这段等待算成了执行。
  贪吃蛇的墙钟花在每批醒着的约 1260 周期上（每个网格点一次 digitalRead 往返，5 s 内 18.3 万个 G 帧），其中约四分之三是替身这一趟：调用锁（FreeRTOS 递归互斥量）的取放约 400、帧与临界区、等待的准备、逐字节读回复。
  因此这里只读一次计时器（截止与第一次判超时共用）、FIFO 里已有字节时由内联的快路径直接读（等待代码不内联，不再每字节保存恢复寄存器），flushSpiWrites 先不加锁看计数为 0 就返回（millis / delay / 每个帧都调它）：每次往返约少 220 周期（1262 → 1043），贪吃蛇 1.10x；
  调用锁没动（换掉要改优先级继承语义）。往返时刻因此提前，事件时刻移动不超过 3 个网格点。
  多核芯片装了 UART0 驱动时不停——中断使能与阈值是读改写的寄存器，别的核上的驱动发送时随时在改，开关唤醒只能经驱动的自旋锁，回复后两次加锁同样比原地查长。
  单核芯片上驱动的改动都在关着本核中断的临界区里，替身关着中断直接写与它互斥；没装驱动时没人改它们；UART0 的 uartBegin 持 callLock，驱动安装不与等待交错。
  唤醒用的 UART0 中断源每个核只能有一个非共享向量（IDF intr_alloc 的 find_desc_for_source），驱动装上时它就是驱动的：替身经 --wrap 接管 esp_intr_alloc / esp_intr_alloc_intrstatus（驱动实际调用的）/ esp_intr_free 里 UART0 这一个源，
  驱动的向量换成分发函数 uart0Isr（平时转调驱动的处理函数；唤醒开着且回复到了时只关唤醒、不转调，回复不进驱动的环形缓冲、不触发 onReceive），没装驱动的核由替身在第一次停下等时自己分配。
  中断矩阵同一时刻只把 UART0 接到一个核：平时是驱动的核，等待的核不是它时临时改接（P4），Call 退出时接回。Xtensa 上不停下等，UART0 的分配原样穿透。
- setup() 由核心 main.cpp 的 loopTask 跨翻译单元调用，--wrap=_Z5setupv 换得到；替身先报到（Z 帧）、取本次启动的随机数种子（r 帧，一次需要回复的调用），再调用原 setup()。
- 硬件随机数：IDF 的 esp_fill_random 与 esp_random 在同一翻译单元（hw_random.c），内部调用 --wrap 换不到，两个入口都接管；Wi-Fi MAC 库 libpp 的 hal_random 直接读随机数寄存器（实测一次连网 + DNS + HTTP + UDP 调用 22 次，
  esp-emu 上 S3 每次运行读到的不同、C3 读到 0），它的调用者（lmac.o、if_hwctrl.o）在别的目标文件里，同样换得到。生成器是按公开说明自己写的 SplitMix64（Vigna，公有领域），一次取数用输出的高 32 位，
  esp_fill_random 每 4 字节取一次、低字节在前。状态用自旋锁保护，临界区只有状态的那一次 64 位加法，按 ISR / 任务分别进入：调度器启动前（栈保护初值、全局构造函数）、中断里、双核同时取数都成立
  （去掉锁时 S3 两个核同时取会取到重复的数与撕裂的状态，端到端用例据此断言）。esp_random 在 IDF 里放在 IRAM，替身保持（取数路径内联进 IRAM 入口）。
  状态上电时是固定常量，setup() 入口取到种子后重设；主机不回复（没有主机在听，等到 5 s 超时）时保持上电序列。
  取种子是 setup() 入口的一次主机往返：setup() 的第一条语句比以前晚 37 us（S3）/ 65 us（C3），约两三批指令（一批 4000 周期：S3 16.7 us、C3 25 us），Serial.begin() 的耗时不变。
- --wrap 只替换未定义引用，同一翻译单元内部的调用截不到：DHT::readTemperature 调 read、OneWire::search 调 reset 就是这样，所以每个公开入口都要接管。
- 行协议只走 UART0 的发送 FIFO（hal/uart_ll.h），与用户选的控制台、ROM 打印镜像无关；临界区按 ISR / 任务分别进入。
- UART0 发送 FIFO 只有一把锁 txMux（2026-11-29）：协议帧整帧持它；IDF UART 驱动的写入（--wrap uart_hal_write_txfifo，Serial、printf、驱动发送中断都经它）与 ROM putc1（--wrap ets_install_putc1，log_x、ets_printf）也持它写，别的核的用户字节不会落进帧中间。锁序 驱动 → txMux，持 txMux 时不拿驱动的锁。之前经典 ESP32 BLE 约六次挂一次即 VHCI 帧被 Serial 字节切断（test/sim/firmware.test.mjs 的 UART0 共用用例）。
- SPI 模式（SPI_MODE0..3）随 S 帧上报，只在 spiStartBus/spiSetDataMode/spiTransaction 改变它时发帧，逐事务的 beginTransaction 不增加帧；字节在替身里换成线上顺序（LSB 先行倒序）。
- 替身不安装 UART0 驱动：等回复只读接收 FIFO（唤醒用的中断向量没装驱动时替身自己分配），用不着它。以前第一次主机调用时替身先装了驱动，sketch 的 Serial.begin() 发现参数不同只能卸掉重装；
  UART0 驱动被重装过之后，esp-emu 里崩溃时的 panic 文字成两份逐段交错（PPanianic hac handlndler …，sketch 自己 Serial.end() 再 begin() 也一样），崩溃日志读不出来，一装一卸一装还多占 0.1~0.2 ms 固件时间。
  驱动没装时 Call 不碰中断（IDF 的 uart_disable_intr_mask 访问的驱动上下文要到 uart_driver_install 才建好，没装时调用会崩），早到的用户字节留在 FIFO 里由 awaitReply 读进 carry。
- 需要回复的调用（Call）不经 UART0 驱动的接收中断等回复：最外层 Call 关掉驱动的接收中断（先把驱动缓冲里已有的用户字节按序移进 carry），直接轮询接收 FIFO，退出时恢复原来的使能；
  驱动要等 FIFO 满阈值或接收超时才搬字节、再唤醒任务，那段等待（实测每次 0.25~1 ms）曾整段计入固件时间。现在一次往返只占到主机的下一个网格点（esp-emu 一批 4000 周期），之后固件读回复、返回调用者的时间见上一条的测量。
- I2C 事务按总线时钟占用固件时间：SCL 周期数（起始 1 + 每字节 9 + 停止 1，写后读另加重复起始与地址头；地址头无应答只算第一个地址头）/ i2cInit、i2cSetClock 给的频率，往返短于它时补足（holdUntil：能让出 CPU 时睡到到点前 40 us 再原地等到点，睡眠由一次性 esp_timer 唤醒、不依赖 tick；调度器未运行、在中断里或关着中断（xPortCanYield）时全程原地等，那时阻塞会原地挂死。
  占线期间别的任务照常运行，与真驱动挂起任务等中断一致；提前量盖住唤醒延迟（不留时事务多出约 21 us），事务时长不变。原地等的每条指令模拟器都要执行，睡眠时它直接走到下一个中断：
  常见事务 0.1~0.8 ms、以前全程原地等，不停读传感器的固件九成批末 PC 落在读计时器上，改后同一固件仿真快 2.5~3 倍。定时器只有一个，两条总线同时有事务时后到的任务原地等）；
  写也要等主机回应答状态（设备可以按状态 NACK 写，如测量中的 SGP40、扫描与 begin() 靠探测判断设备在不在），所以不做只写流式。
- 未接 MISO 的 SPI 不再逐字往返主机：事务内连续相同的字合并成 F 帧；delay/millis/micros/vTaskDelay 也经 --wrap 接管，读时间与让出 CPU 前先冲出，主机看到的线序与时刻不变。
- --gc-sections 去掉没被调用的 __wrap_ 函数，它们引用的库符号也跟着消失，所以没用 DHT 库的固件照常链接。
- 图形库头文件用 __has_include 探测（替身与 sketch 共用 include 路径），没用这些库的固件不编译这一段；Adafruit_GFX 的字号与字体是 protected 成员，经派生类成员指针读取，需要 GFX ≥ 1.6（textsize_x/textsize_y）。
- 文字入口先调用原函数再上报，前后各一帧括号；print() 经子类虚表到达 Adafruit_GFX::write（虚表在子类翻译单元里，--wrap 换得到），GFXcanvas 的虚表与 write 同在 GFX 翻译单元，换不到。
- TFT_eSPI 的画字虚函数与虚表同在 TFT_eSPI.cpp，--wrap 换不到：改接管 sketch 引用的完整对象构造函数 C1，原位构造同布局子类 IterbTftText（只覆写 drawChar ×2、drawGlyph，static_assert 保证布局不变），
  库内部的虚调用于是先到替身；嵌套只报最外层；fillScreen 只对被接管对象（虚表指针比对，不依赖 RTTI）报清屏。TFT_eSprite 在库内部构造，不经 C1，看不见。
- 深度睡眠（esp-emu 0.51.0 的 C3/S3 没有 RTC_CNTL 睡眠状态机：IDF 关着中断等入睡中断位，中断看门狗超时后 panic 复位；1.2.0 起 C3 的定时唤醒原生，S3 仍挂）：替身接管入口，唤醒源由 enable/disable 包装记下（先调原函数，ESP_OK 才记），
  入睡时 RTC 段分块上传再发 z 帧（末字节 mayReturn），等回复——主机接管时不回复（CPU 停住，唤醒是复位）；QEMU 与 esp-emu 的原生睡眠回 [0]，走 IDF 原实现。esp_deep_sleep(us) 与 enable_timer、deep_sleep_start 同一翻译单元，整个入口接管。
  唤醒后的 RTC 段恢复放在 IDF 启动的 CORE 阶段（ESP_SYSTEM_INIT_FN，优先级 199，堆与 esp_timer 已就绪，全局构造函数之前）：C++ 构造优先级在 Xtensa（S3）上不管用——链接脚本把 .ctors.* 只在每个目标文件内部排序、IDF 倒序执行整张表，
  替身排在最前，构造优先级 101 反而最后执行（S3 实测 sketch 的全局构造函数先读到冷启动值）。FIXME（上游缺口）：RTC 段搬运与唤醒原因包装是主机接管时的临时缓解，esp-emu 补上 S3 深睡与 C3 GPIO 唤醒后按芯片 / 唤醒源改走原生、全部原生后删掉，见 HOST_CONTRACT §18.4。
- 引脚保持：gpio_hold_en / _dis（S3 上 rtc_gpio_hold_en / _dis）发 k 帧；深睡中哪些脚保持、唤醒后哪些仍保持按 IDF gpio.h 的说明在替身里用 SoC 宏算（SOC_GPIO_SUPPORT_HOLD_SINGLE_IO_IN_DSLP、rtc_gpio_is_valid_gpio、gpio_deep_sleep_hold_en），主机不认芯片。
- panic：Arduino 核心已经 --wrap=esp_panic_handler（platform.txt），不能再包一层；替身用它公开的钩子 set_arduino_panic_handler（接管 set/get，sketch 的钩子照样被转调）。
  panic 里只在 300 万周期内拿得到协议锁时发帧（另一个核卡在发帧中途时被 panic 停住，等下去会让 panic 本身挂死）；每次启动只报第一次进入。
  PC 取 IDF 记下的本核异常帧（esp_private/panic_internal.h 的 g_exc_frames + panic_get_address，与 IDF 寄存器转储的 PC 行相同）：钩子收到的 info->pc 是 panic_info_t.addr，
  伪异常（Xtensa 的 Coprocessor exception、Debug exception 含 abort()、中断看门狗、Cache error）不填它，一直是 0。帧里另带 xTaskGetSchedulerState() 是否已启动（只读变量、不取锁），
  esp-emu 1.1.0 带 ELF 时主机关掉模拟器的 panic 拦截（set_panic_intercept(false)），固件自己的 panic 处理照常打印并复位；1.0.0 的拦截关不掉，处理函数会再进一次（串口里 “Panic handler entered multiple times”）。
- GPIO 中断服务：gpio_install_isr_service 只观察（结果原样返回），装不上（不是“已装好”的 ESP_ERR_INVALID_STATE）时发 J 帧（错误码、调度器是否已启动）。
  双核芯片上 IDF 的 gpio_isr_register 总是经 esp_ipc_call_blocking 到目标核注册，调度器启动前 IPC 不可用（ESP_ERR_INVALID_STATE → 安装返回 ESP_ERR_NOT_FOUND），
  全局构造函数里的 attachInterrupt（PJRC Encoder 全局对象）什么也没挂上——实物同样（arduino-esp32 #7343），不是仿真缺口；Arduino 核心只记日志，结果的 warnings 如实说明。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
