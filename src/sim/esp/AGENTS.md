# esp/

2026-11-20（返回码）：替身的 I2C NACK 按 IDF 5.5 i2c_master.c 返回：只发地址的探测 ESP_ERR_NOT_FOUND（endTransmission 2），带数据的写与读 ESP_ERR_INVALID_STATE（endTransmission 4，requestFrom 0）；以前一律 ESP_FAIL（2）。

2026-11-20：hostlink 的 I2C 写事务遇到数据字节 NACK 即中止、发停止位并回 [2, n]（n = 已上线字节数），替身按此计线上时长并返回与地址 NACK 相同的错误；以前一律回“已应答”，Wire.endTransmission() 对被拒的命令也返回 0。

2026-11-13：port 为接线的 I2C 引脚对安装共享 watchI2cPins 写/ACK 解码器，支持 U8g2 软件 I2C 屏幕；硬件 HAL 事务仍直接进入同一总线，每对引脚只安装一次。不是周期精确 GPIO 支持，也不新增软件 I2C 读数据能力。

adc-pins.json: ESP32 各芯片 ADC 物理通道（IDF v5.5.5 b774170ff46），按 ADC1/2 与通道顺序列 GPIO；C3 默认 oneshot 限制另列，不抹掉物理 ADC2。adc.mjs 同源拒绝不支持的模拟注入；esp-emu 芯片上电压接到焊盘时静态判断（wired：C3 ADC2 → SIM_ADC_ONESHOT_UNSUPPORTED，S3 ADC2 → SIM_ADC2_ARBITRATION_UNMODELED），经典 ESP32（QEMU）报告替身读时的拒绝帧。
pad-analog.mjs（2026-11-25）: esp-emu 的 ADC 焊盘电压；接了模拟输入时挂上联合仿真（cosim_attach，心跳 1 s），每只脚登记一个部件（Register{Claim.analog}，模拟器同一次 service 回 RegisterAck，拒绝即 SIM_UNSUPPORTED），AnalogDrive{pin, millivolts} 设电压，网格点取走心跳；电压随固件复位保留、随实例释放消失。实测挂不挂联合仿真每批输出与 cycles() 逐批相同。1.3.0 起六颗芯片都有 ADC 校准位（H2 #77、C3 #76 已由上游修好），不再有未校准芯片表。

2026-11-10：hostlink 同步应答直接构造 ASCII 十六进制行，减少 Buffer 拼接；帧格式、分片、普通串口分流和回复字节保持一致。
2026-11-11：新版 I2S 的接管入口改为按需链接（firmware/esp32_shim_i2s.cpp），只用旧版 I2S 驱动的固件不再被冲突检查误判而在 setup() 之前 abort。QEMU 上主机回复按接收 FIFO（128 字节）分段，等固件的 '+' 再写下一段。
2026-11-11：硬件随机数可复现。替身接管 esp_random / esp_fill_random / hal_random，setup() 入口用 r 帧取本次启动的种子；random.mjs 按运行种子与启动序号派生。替身不再安装 UART0 驱动（交给 sketch 的 Serial.begin()）。

2026-11-15：panic 的 ! 帧 PC 取 IDF 的异常帧（g_exc_frames + panic_get_address），伪异常（协处理器、看门狗、Debug exception）以前报 0；帧里加“调度器是否已启动”。esp-emu 1.0.0 的 S3 把 CPENABLE 复位成 0（硅片上 FPU 可用），当时调度器启动前的 Coprocessor exception 由引擎以 SIM_UNSUPPORTED 拒绝；1.1.0 修好（#60，2026-11-17），判定与 BootFacts / createEspPort 的 onPanic 一起删除。GPIO 中断服务装不上（双核芯片在全局构造函数里 attachInterrupt，IDF 经 IPC 注册、调度器前不可用——实物同样失败）由 J 帧写进 warnings。

2026-11-21（I2S 节拍）：新版 I2S 按 IDF 通道状态机：enable 记 DMA 起点、发 M 帧（BCLK = 采样率 × 槽宽 × 2、WS = 采样率，主机登记为外设时钟，引脚观测有频率），disable 停；读第 n 个字节等到 起点 + n / 字节率（DMA 环 dma_desc_num × dma_frame_num 帧，读晚了更早的被覆盖），写按线上时刻排、放完才返回，timeout_ms 照 IDF 返回 ESP_ERR_TIMEOUT；未 enable 读写、enable 中 del_channel 回 ESP_ERR_INVALID_STATE。以前每次调用按取整毫秒等，单采样读写不占时间（800 个 8 kHz 采样 20 ms 读完，实物 100 ms），enable/disable 是空操作，BCLK 观测恒 0。

> L2 | 父级: ../AGENTS.md

2026-11-20：固件软 AP 的数据面。softap-peer.mjs 是固件软 AP 与虚拟手机（wifi-client）之间的链路：软 AP 事实来自 V 帧（radio.mjs 的 onSoftAp：AP 凭据、5 启动、7 停止、6 站点握手完成、新增 8 站点离开），数据帧来自替身新增的 n（AP 接口发出的以太网帧，分块）/ m（取一帧给 AP 接口，回复首字节 0 无虚拟手机 / 1 空 / 2 带帧）帧；冷启动、固件重启、断电时作废。能力 wifi-softap-peer 只给 esp-emu 上有 Wi-Fi 的 C3/S3/C5/C6。FIXME 与缘由见 firmware/AGENTS.md。

成员清单
firmware/: 固件侧替身（ESP32 族），--wrap 接管模拟器没有的外设；子地图见 firmware/AGENTS.md。
variant.mjs: 构建变体；ESP32 族唯一的 --wrap 清单，属性进入构建目录身份，与普通构建互不干扰；替身主体是 extraSources，新版 I2S 的接管入口是 onDemandSources（按需链接，只在固件引用了新版 I2S 驱动时链进来）。
cpu-trace.mjs: CPU 采样诊断（simulate 的 cpu: true，只在 esp-emu）；每批指令后记下各核 PC，环形缓冲留最近 512 次，结果给各核最后 PC 与所在函数（ELF 函数符号表）、窗口热点、最近 16 个原始 PC（交给 addr2line）；只读模拟器状态，不开时引擎不创建它。
link-audit.mjs: Arduino_GFX 的 HWSPI（直写 CS/DC 寄存器）、ESP32SPI（库在 ESP32 上的缺省总线，直写 GPSPI 与 GPIO 寄存器）、SWSPI（GPIO 置位/清零寄存器位翻转）在 ESP 上按确切 begin 方法符号与 SPI needs 报 DEVICE_DRIVER_BYPASSED（ESP32SPIDMA/QSPI 由 spi_device_* 规则覆盖，并口/RGB 面板总线没有可接的模型）；仅文件初始化符号的公开 HAL transport 不误伤，归因是保守库级而非运行时引脚级。链接审计；启动前读 ELF 符号表，规则是一张表（固件跑不下去、绕开替身的驱动、时序器件缺接管入口、屏上文字是否可观测），只在接电路时运行；射频用途表（RADIO_USES：wifi、wifi-softap、esp-now、ble（LE 主机）、bt-classic（BR/EDR：BluetoothSerial、A2DP……）、bt-hci（没有主机栈、固件自己说 HCI）、sntp、tls）不接电路也读，进结果的 radio.linked；经典蓝牙没有模型，classicBluetoothWarning 给一条 driver 'bt-classic' 的警告（带虚拟控制器拒绝的 BR/EDR 命令）；经典 ESP32（QEMU）上 IDF ADC 驱动（adc_oneshot_read / adc_continuous_read）绕开 analogRead 替身记 adc-idf（受害者 needs adc；esp-emu 芯片上电压在焊盘上，不报）
  设备级结论逐设备给出（unsupported='report' 时进结果 unsupported[]），接管表同时给出 level/via（DHT 库接管 → library，pulseIn 接管 → device）；elfFunctions 给 cpu-trace 提供按地址排序的函数符号表。
hostlink.mjs: 主机侧行协议；把帧从串口流里摘走，操作码查表翻译成 McuPort 上的事实（文字帧交给 ../world/text-frames 的同一张表），其余字节才是用户串口。生命周期帧：! panic（核、异常帧 PC、调度器是否已启动、原因）、J GPIO 中断服务没装上（IDF 错误码、调度器是否已启动 → warnings driver 'gpio-isr'）、k 引脚保持（保持期间 P/L 不改变驱动）、y/z/b/j 深睡（不接管深睡的端口对 z、b 回 [0]）、l/e 浅睡（不接管的端口对 l 回 [0]；waveforms() 给浅睡判断还在跑的主机波形）。 UART1/2 的 u 帧（固件写出的字节）交给 UartLink.send，按配置的波特率逐字节到达设备；设备回给固件的字节同样在各自的停止位结束时才进接收缓冲（atStop）；q 帧是 flush(false) 丢掉已收到未读的字节。
  主机 → 固件是一条有序流（hostInput：回复行与控制台字节）；给了 window（QEMU：UART_RX_FIFO_BYTES = 128）时一段不超过它，长回复每段末尾放 '+'，等固件回 '+' 帧再写下一段。
port.mjs: 端口工厂；esp-emu 与 QEMU 共用同一语义，差别只在 hw；端口带文字层 port.text（TextScreens）；端口 via = 'hal-shim'，能力表 espCaps(chip) 与 simCapabilities 共用。引脚名优先取板卡 variant（XIAO ESP32-C3 的 D6 是 GPIO21），GPIO 矩阵可任意映射，总线与第二路串口按固件声明的引脚对动态建立，接了设备却没有固件串口打开的线路运行结束时写进 warnings；各芯片额外能力是一张表。
pulses.mjs: 波形合成；LEDC 参数合成 PWM 边沿，同一引脚重复同参写入保持原相位，参数变化才重排波形；RMT 帧按引脚排队，边沿按理想时刻定时生效（IDF 字节编码器的位型先展开成符号），复位时取消未发边沿。整机掉电仍由 McuPort 整批释放 MCU 输出。舵机、LED、灯带、扬声器不需要知道波形从哪来。
i2s-hub.mjs: I2S 样本枢纽；位宽与声道只在这里出现。
nvs.mjs: NVS 分区生成（IDF 文档的 version 2 页格式），只写不读。
provision.mjs: 已配网设备；provisioned 的 wifi-ap 凭据按 Wi-Fi 驱动自己的存储形状（nvs.net80211：sta.ssid / sta.pswd / sta.minauth）写进本次分区表的 nvs 分区。
boot.mjs: 启动事实（port.boot）；上电、关电再开电、esp-emu 上固件自己重启各算一次启动，替身在 setup() 入口的 Z 帧算进了 setup；最后一次启动后没进 setup() 时运行警告 driver 'boot'，结果的 boot 由 sim/index 的 bootResult 给出。不是上电的启动（固件自己复位、深睡唤醒）记进 restarts：原因取 panic 钩子的 ! 帧（有就是 panic），否则取下一次启动 Z 帧带的 esp_reset_reason()，没报到为 unknown；除 deep-sleep 与 sw 外 unexpected，warnings 另有 driver 'restart'；事件 firmware-restart。
sleep.mjs: 深度睡眠（port.sleep，esp-emu 接电路时）；替身的 y（RTC 段上传）/ z（睡眠请求）/ b（这次启动是不是唤醒）/ j（按块取回 RTC 段）帧；入睡时 CPU 停住、引脚按保持规则释放，唤醒规则按事实：timer 排定时器，ext0/ext1/gpio 每次引脚变化判电平，touch inert，ulp 让运行停在入睡时刻（deep-sleep-unmodelled-wake）；
  唤醒 = 引擎 resume（软件复位，Flash 保留）+ 仍保持的脚继续锁住；关电结束睡眠并丢掉 RTC 段；结果 sleep.deepSleeps 与事件 deep-sleep / sleep-skip；deepSleepCaps(chip) 给 simCapabilities 的 lifecycle.deepSleep（唤醒源随芯片，来自 IDF soc_caps.h；nativeSources 来自 ESPEMU_NATIVE_WAKE）。
  2026-11-25 原生睡眠：ESPEMU_NATIVE_WAKE（esp-emu 1.2.0：esp32c3 的 timer）覆盖了固件配的全部唤醒源、z 帧的 mayReturn 为 0 时 enter 回 [0]，固件真的入睡，模拟器请求复位即唤醒（nativeRestart；之前有 panic 则以 wake panic 结束、按固件重启记），
  不取 RTC 段、b 帧回 0，唤醒时刻来自模拟器的 RTC（C3 30 分钟长约 60 ppm）；引脚、记录（deepSleeps[].native）与事件同主机接管。
  2026-11-26 浅睡：替身 l 帧（入睡请求：定时与全部唤醒源，含浅睡专用的 GPIO / UART / Wi-Fi / BT / USB）与 e 帧（返回值、唤醒原因）；ESPEMU_NATIVE_LIGHT_WAKE（esp-emu 1.2.0：esp32c3 的 timer）覆盖全部唤醒源且主机没有还在跑的 PWM/RMT 波形时 lightEnter 回 [0]，
  模拟器自己睡、自己叫醒，记录 lightSleeps（算进 sleptUs）、事件 light-sleep / sleep-skip（light: true），引擎按 lightCoarseUntilUs 快进；否则不回复、运行停在入睡时刻（light-sleep-unsupported，gap：chip / wake-source / waveform / early-wake）；lightSleepCaps(chip) 给 lifecycle.lightSleep，LIGHT_SLEEP_GAP 是各芯片的实测事实。
random.mjs: 随机数种子（port.random）；持有运行种子（宿主的 simulate({seed})，不给为 DEFAULT_SEED = 0），回答替身的 r 帧：第 n 次启动的种子 = 以运行种子为初始状态的 SplitMix64 的第 n 个输出（n = port.boot.starts），64 位小端；
  SEEDED_ENTRIES 是替身接管的入口名（能力声明用），结果的 random 由 sim/index 的 randomResult 给出。
softap-peer.mjs: 固件软 AP 与虚拟手机之间的链路（port.softAp）：attach 一台 wifi-client（多了 SIM_CIRCUIT_INVALID），poll 回 m 帧，fromFirmware 收 n 帧（单播只交给握手完成的站点），radio 收 V 帧里的软 AP 事实，reset 在冷启动 / 重启 / 断电时清空；引擎在 attach 时拿到口令（esp-emu 交给内建客户端）。
radio.mjs: 射频事实；替身 V 帧（固件交给 esp_wifi_set_config 的凭据、默认事件循环上的 WIFI_EVENT/IP_EVENT）整理成结果的 radio.wifi：凭据（带可直接用的 wifi-ap 参数）、合并后的关联结果与 IDF 原因码名字、软 AP。
ble-controller.mjs: 虚拟 LE 控制器（只有 LE：LMP 特性置 BR/EDR Not Supported，BR/EDR 与厂商命令回 Unknown HCI Command 并按 opcode 计数，支持命令位图由命令表算出）；命令应答是一张表，异步命令先 Command Status 后结果事件；多个对端（手机、外设）各一条连接、ACL 按句柄路由；扫描与发起连接按固件的扫描参数、过滤策略与重复过滤收对端的广播；事件按 Event Mask 过滤；HCI Reset 与冷启动（port.onBoot）清空连接与扫描状态。

行协议
固件 → 主机：0x1E + 操作码 + 十六进制载荷 + \n；需要结果的调用同步等 0x1E + 十六进制 + \n（替身直接读 UART0 接收 FIFO，FIFO 空着时 RISC-V 芯片停在 WFI、由 FIFO 满中断唤醒；esp-emu 的主机在发完请求的那一批指令之后的网格点回复，往返不超过模拟器一批指令；I2C 事务另按总线时钟占用线上时长）。
P pinMode · L 输出电平 · [ 文字括号开始（对象） · ] 括号结束（对象、刷新 / 缓冲面 begin、库） · C GFX 字符（对象、字符、写前写后光标、倍数、行高、自定义字体、颜色） · Y U8g2 文字（对象、字形 / latin1 / UTF-8、倍数、参考点、宽、字高、ascent、descent、锚点、方向、绘制颜色、数据） · E TFT_eSPI 字形（对象、码点、屏幕坐标、宽、高、倍数、锚点、颜色） · K 清屏（对象、库） · G 读电平 · A 读毫伏（GPIO 一字节，需应答）或 ADC 拒绝（GPIO + 原因码，单向） · W PWM 参数 · R RMT 符号（标志字节 bit0 结束帧；bit1 放完时回复一字节，经典 ESP32 / QEMU 用） · B RMT 字节编码（位型 + 原始字节） · I I2C 引脚 · w/x I2C 事务 · S SPI 引脚与模式（MOSI、MISO、SCK、SPI_MODE0..3） · s SPI 只写（MISO 不回固件） · F SPI 重复字 · t SPI 收发 · N I2S 配置（含槽宽） · M I2S 通道 enable/disable（主机据此在 BCLK/WS 上登记外设时钟） · O I2S 写 · Q I2S 读 · H HCI 包 · h 取 HCI 事件 · n 固件 AP 接口发出的以太网帧（末块标志 + 字节，分块） · m 取一帧给 AP 接口（需应答：0 无虚拟手机 / 1 空 / 2 + 帧） · T 主机时间（微秒） · p pulseIn · D DHT 读取 · U UART1/2 配置 · u UART1/2 发送 · a UART1/2 轮询接收 · V 射频事实（凭据、STA 启动 / 关联 / 断开原因 / 拿到 IP、软 AP 启动 / 站点连上 / 停止 / 站点离开） · J GPIO 中断服务装不上（IDF 错误码 u32、调度器已启动 u8，单向） · l 浅睡请求（定时 u64、源个数、每源同 z 帧；需应答：0 = 交给模拟器，不回复 = 运行停下） · e 浅睡返回（IDF 返回值 i32、唤醒原因种类 u8，单向） · Z 进入 setup()（无载荷，启动事实） · r 取本次启动的随机数种子（无载荷；回复 8 字节小端，紧跟在 Z 之后） · + 分段回复读完了一段（无载荷，只在主机分段时出现）。
主机 → 固件：分段的回复里，段尾的 '+' 不是数据，替身读到它就回 + 帧；不分段的引擎（esp-emu）回复里没有它。

架构决策
- 同一个固件、同一份替身跑在 esp-emu（C3/S3 等，周期时钟）和 QEMU（经典 ESP32，墙钟）上。十六进制帧能穿过任何只认文本的串口通道，所以不依赖 GDB 或内存写，esp-emu 的 WASM 版也能用。
- 等回复的读从不阻塞任务（直接读接收 FIFO，超时 5 s；能停在等中断时由 FIFO 满中断唤醒，否则原地查，见 firmware/AGENTS.md），调度器还没启动（C++ 全局构造函数，如 RotaryEncoder 构造时 digitalRead）或被挂起时同样成立。那时阻塞会让 FreeRTOS 在 vListInsert 里死循环，固件永远到不了 setup()，而回复是否恰好先到只取决于模拟器批次边界（源码多一行 delay 就翻转）。
- 启动事实来自固件自己：替身接管 setup()（_Z5setupv）在入口报到，固件卡在启动阶段时结果明说 boot.setup false，而不是让宿主读成“屏没亮”；不从串口文本推测。
- 硬件随机数由种子决定：模拟器的随机数寄存器不受宿主控制（esp-emu 0.51.0 实测：新进程里第一次运行每次读到同一串，同一进程里第二次运行读到另一串，寄存器的状态跨模拟器实例延续；QEMU 上两次运行读到的也不同），
  未设种子的 random()、randomSeed(analogRead(未接脚)) 都走它，宿主对同一固件跑两次比较输出时差异就不是输入造成的。替身把 esp_random / esp_fill_random 换成 SplitMix64 序列，
  状态上电时是编译进替身的常量（setup() 之前的取数每次启动相同），setup() 入口取到主机按“运行种子 + 第几次启动”派生的种子后重设：同一固件、电路、刺激与种子，随机数逐个相同；
  关电再开电、固件重启之后序列不同，整次运行仍可复现。esp-emu 上连时序一起可复现，QEMU 上只有序列（时序随墙钟）。Wi-Fi MAC 库里直接读寄存器的 hal_random 一并接管；
  固件里别的直接读随机数寄存器的代码（没有经这三个入口）不受种子控制，这是已知边界。不接电路的运行没有替身，结果如实 random.level 'unverifiable'。
- 回复之前读到的字节属于用户串口：替身存着，经接管的 uartAvailable/Peek/ReadBytes 优先交还用户。
- 固件没有周期精确的 GPIO，所以这条路径不声明 edges 能力。DHT、HC-SR04 只有走接管入口（Adafruit DHT 库、pulseIn/pulseInLong）才放行：替身的 __wrap_ 函数没被调用时会被 --gc-sections 去掉，它在不在 ELF 里就是证据；手写位翻转诚实拒绝。
- IDF RMT 发送（FastLED 走这里）接管到叶子编码器：通道与编码器都是替身自己的对象，用户的组合编码器照常运行，波形时长真实占用固件时间。经典 ESP32（QEMU，墙钟）上结束帧带确认位，替身等主机在这一帧放完的时刻回复再返回：主机收到帧比固件晚（串口批量到达），只按固件时钟等会让之后的输出跑到灯带前面；esp-emu 按固件时间处理帧，原样按波形时长等。
- UART1/2 的驱动照常安装，只换数据面：发送上报，接收由固件轮询主机队列；回复之前读到的 UART0 字节仍进 carry，互不影响。墙钟引擎上字节节拍按绝对时刻排，迟到时补上。onReceive 事件不会触发。
- 替身只接管表里的入口，表外直接写寄存器的库依然收不到数据；链接审计只能报出已知的库（TFT_eSPI），这是已知缺口。
- 屏上文字是库级事实（level library）：替身在 Adafruit_GFX::write、U8g2 的绘制入口与 TFT_eSPI 的画字虚函数（经构造函数接管）执行之后上报，绘制本身不变；文字属于哪块屏由括号里的总线流量决定（直接绘制的驱动在写字时、带缓冲的驱动在 begin/刷新时），
  TFT_eSPI 直写 SPI 寄存器，括号里无流量，文字归不到屏（devices 为空）；看不见的（U8x8、GFXcanvas、TFT_eSprite、只经派生类构造的 TFT_eSPI）由链接审计写进 warnings 与结果的 text.blind；固件没有调用任何被接管的入口时 text 目标 TEXT_UNOBSERVABLE，不伪造。

- 固件卡在哪由 CPU 采样回答（cpu-trace.mjs），不靠猜：模拟器 WASM 自带 num_harts/hart_pc，引擎每批之后读一次，零侵入、不改时钟，不需要改模拟器或接 GDB。
  已知用例：ESP32-S3 上 ESP32Servo 3.2.1 与 Adafruit GFX 同时链接时 attach 卡住，采样指到 ESP32PWM::checkFrequencyForSideEffects —— 库在 MCPWM 路径上把 timerNum 置 -1 后仍读 timerCount[-1]，
  GFX 带进的全局 SPI 对象恰好排在 timerCount 之前，读到的是 SPI.paramLock 互斥量指针（约 10.7 亿次循环）；这是库的越界读，实物同样卡，引擎不掩盖它。
- MCPWM（ESP-IDF 旧版 driver/mcpwm.h）由替身接管（只在 SOC_MCPWM_SUPPORTED 的芯片上定义）：ESP32Servo 3.x 在 ESP32-S3 上优先走它，原驱动写寄存器在模拟器里得不到引脚波形；按硬件语义（MCPWMnA/B = 本单元操作器 n 的发生器 A/B，duty_mode 1 为低有效）换成与 LEDC 同一 W 帧，主机波形回放不变。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
