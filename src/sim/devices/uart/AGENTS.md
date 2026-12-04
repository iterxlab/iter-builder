# uart/

2026-12-04（Phase 2A）：rs485 新增 autoDirection 自动流控模式并扩充收发器芯片别名/条目（MAX485ESA、MAX3485E、SP3485E、SP485E、TP8485E；RS-232 补 MAX3232E、SP3232、SP3232EEN）；新增纯数据声明式 UART 协议引擎 described-engine.mjs（支持 uart-sensor 内联描述符）与 described/ 目录（modbus-meter、ndir-gas、mmwave-radar、dy-player 四款内置模型与 PHASE2_UART_DEVICES 汇总数组）。

2026-11-15：新增 UART 协议族模型：at-modem（3GPP TS 27.007 / 27.005 公共子集）、uart-bridge（透传 + 配置态方言）、uart-event（事件 → 帧）、fingerprint（EF01 包协议）；一族一台设备，型号差异是数据表，`chips` 只列逐条核对过文档的型号。

2026-11-16：新增 esp-at（ESP8266 Non-OS AT 固件 Wi-Fi 模组，模组自己是 wifi-ap 的站点，TCP/IP 在 ../net/station.mjs）；at.mjs 加 onBusy（异步命令执行中收到的字节）。

> L2 | 父级: ../AGENTS.md

成员清单
at.mjs: ITU-T V.250 命令行引擎（回显、S3/S4/S5、紧跟 S3 的 LF 属于上一行、A/ 重复、基本与扩展命令拼接、V0/V1 结果码；一条命令行的应答先留着，等设备给的 whenQuiet 再写出），处理函数返回 {info, result}，result null = 异步、SILENT = 设备已计 unmodeled 不应答、undefined = 表外命令交 onUnknown；回显与应答可分开写（应答时延由设备定）。
at-modem.mjs: AT 蜂窝模组（SIM800/SIM800C/SIM800L/SIM800H、SIM868、A7670C、SIM7600CE、Air724UG）：MODEM_MODELS 表给出厂波特率（null = 自动波特率，电路必须给 baud）、串口可用时间、身份字符串（手册例子之外为 null → unmodeled）、注册查询命令、专有设置命令与出厂设置（null = 手册没写 → 依赖它的行为计 unmodeled）；场景 set sim/registration/rssi/operator，动作 sms、call、hangup；来短信按 +CNMI <mt> 存储报 +CMTI 或直送 +CMT（<mode> 0 进 TA 缓冲、<bfr> 决定送出或清掉），+CSDH 控制文本头，号码与正文按 +CSCS 换字符集，<mode> 取值、组合限制与空 <alpha> 写法是型号数据；数据/HTTP/TCP/GNSS 命令计 unmodeled。
esp-at.mjs: ESP8266 Non-OS AT 固件 Wi-Fi 模组（ESP-01/ESP-01S）：依据 ESP8266 Non-OS AT Instruction Set V3.0.5、AT Command Examples V1.3、IS V1.5.4（弃用写法）、ESP-AT User Guide（消息形状）；Wi-Fi 模式 / CWJAP（_CUR/_DEF、转义、+CWJAP:<code> FAIL）/ DHCP / 静态地址 / MAC、TCP/UDP 单连接与多连接、CIPSEND '>' 与对方确认后 SEND OK、+IPD（CIPDINFO）、CLOSED、CIPSERVER（wifi-ap 的 request 连得上）、透传 20 ms 成包与 +++、DNS / PING、UART_CUR/_DEF；Flash 跨 AT+RST 与断电；出厂模式与 GMR 版本手册没给（参数，否则 unmodeled），SSL 不伪造（unmodeled，记 tls），模式 2/3 的 192.168.4.0/24 冲突计 unmodeled。
serial-hmi.mjs: Nextion / 淘晶驰 TJC 串口屏：依据 Nextion Instruction Set 与 TJC 资料中心（返回码同码同义）；HMI 工程（页面、控件、属性初值、global、发送键值、事件代码）是电路数据，指令 FF FF FF 结尾，赋值 / page / dp / get（0x70/0x71）/ sendme（0x66）/ click / vis / tsw / ref / rest / printh / prints，bkcmd 0–3 与返回码 0x00–0x20，touch 动作发 0x65 并执行事件代码；click 的 0x65、绘图与睡眠中的指令计 unmodeled。
transceiver.mjs: 线路收发器：rs485（MAX485/MAX485ESA、MAX3485/MAX3485E、SP3485/SP3485E、SP485E、TP8485E；手动 DE/RE 门控、截断、回显、tied 跳线，及 autoDirection 自动流控模式——与 de/re 接线或 tied 互斥、发字节自动使能驱动器无回显且空闲监听、对端争用照常记 collision、手册数据率上限）与 rs232（MAX232、MAX3232/MAX3232E、SP3232E/SP3232/SP3232EEN，与 uart-peer 同形 + 120 kbps 保证速率）。
described-engine.mjs: 纯数据声明式 UART 协议引擎：支持魔数帧头对齐、定长/长度字节变长帧、帧尾与 5 种校验和（sum8/negSum8/invSum8（支持 seed/seedRxByte/seedRxBytes）/xor8/modbusCrc16）、请求/应答指令表、Modbus-RTU 寄存器映射、周期主动上报与 12 种物理量编解码（u8/u16be/u16le/i16be/i16le/u24le/i24le/u32be/u32le/u32cdab/f32be/f32le + scale/offset/clamp）；导出 compileUartDescriptor、describedUartDevice 与内联通用设备 uartSensor（type: 'uart-sensor'）。
described/: 声明式 UART 外设描述文件子模块（modbus-meter、ndir-gas、mmwave-radar、dy-player、bl0942）与汇总出口 PHASE2_UART_DEVICES，详见 described/AGENTS.md。
modbus.mjs: Modbus RTU 从站（场景里的总线对端）：CRC-16/MODBUS、t3.5 帧界、03/04/06/16、异常 01/02/03、广播、寄存器表是电路数据。
uart-bridge.mjs: 串口透传模组：数据模式字节到空中一侧（state.air、serial 事件，与 uart-peer 同形），动作 send（与 uart-peer 同一编码）注入空中字节，connect/disconnect 控制连接型链路；配置态方言 hc05（KEY 高上电 38400 AT）、hc06（未连接时按字节间隔受理 AT）、hc12（SET 低 40 ms / 80 ms）、e32/e49（M1M0 配置态 9600 十六进制命令，SPED 波特率回到透传时生效）、transparent（只有数据模式，电路给 baud 与 link）；型号外的引脚加载时失败。
uart-event.mjs: 串口事件源（只接模块 TX 即可）：table（语音模组，帧由项目配置，frames 必填）、em4100-ascii（RDM6300：02 + ASCII 卡号 + 异或校验 + 03，标准版不离场不重发）、line（GM65 条码：文本 + 必填尾缀）；动作 event {id | tag | present:false | text}；MCU 发来的字节只记录、每段计一次 unmodeled。
fingerprint.mjs: EF01 包协议指纹模组（AS608、ZW111）：图像缓冲、两个特征缓冲、按页号的指纹库，“手指”是场景给出的名字；地址不符不应答、校验错回 01、口令改过后 VfyPwd 前不接收、处理 < 0.4 s / 搜索 < 0.3 s / 上电 0.1 s、WAK 有手指时高；数据包传送、记事本、自动注册等计 unmodeled。

架构决策
- 一族一台设备：协议引擎写一次，型号差异全部是数据表（出厂值、身份字符串、方言、命令表）；文档没给的出厂值写 null，由电路给出或让依赖它的行为计 unmodeled，不在模型里猜。
- 空中/网络一侧与 uart-peer 同形（byteLog、serial 事件、send 动作编码），宿主的 channel.uart 可以同样绑定。
- Wi-Fi 模组一侧的网络是真实以太网帧（../net/station.mjs ↔ ../../world/wifi-air ↔ net/wifi.mjs），不另造“套接字级”捷径：模组与 ESP32 固件在虚拟局域网里留下同一种事实。
- 应答时刻用 ../reply.mjs 的统一规则（手册只给最大响应时间）：端口安静一个字符时间后开始，AT 命令行的应答因此排在主机追加的 LF 与其回显之后（V.250 §5.6.1）；回显随收随发，URC 在发生时发出。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
