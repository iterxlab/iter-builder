# world/

2026-12-04：新增无线/红外零轮询闭环空口 `rf-air.mjs`（`rfAir(port)` 同时挂到 `port.rfAir`），`world.mjs` 在 `deviceIo` 上暴露按设备供电门控的 `io.rfAir`（`ook`、`ir`、`nrf24`、`lora` 四类信道），支持 315/433 MHz OOK 实时载波耦合、NEC 红外载波包络与解码帧耦合、双 nRF24L01 信道/地址/auto-ACK/ACK 载荷闭环互通，并预留通用 `lora` 信道供 Phase 3B `sx127x` 挂载；无配对端时单器件测试保持原有行为。

2026-11-15：保持输入（HOST_CONTRACT §12）。deviceIo 加 io.contact(引脚, 闭合电平 | null)：机械触点的状态按引脚单独保存、与供电无关，没电时不作用在引脚上；applyDevicePower 上电时先调设备的 power(true)，再按保存的触点重新接上（同一电平重复驱动无边沿）——断电期间按下、一直按着的键在上电那一刻接通，设备不各自重驱。io.handAfter 是不受供电门控的手的定时动作（hold 到点松开）。button、rotary-encoder 的触点走 io.contact；keypad 的行列电平是解算结果，仍走 io.drive，掉电不再松手，上电时重新解算。

2026-11-15：设备供电 = 自己的开关 且 供电来源有电（HOST_CONTRACT §5.1）。live.switchOn 单独保存 {device, power} 的开关，整机电源 mcuSupply 只由 {power} 改；两者任一变化都用 regateDevicePower 按同一算式求实际供电，整机再上电不再把单独关掉的器件复电，整机无电时单独上电的 MCU 供电器件也不算有电。power:"external" 的器件只看自己的开关。

2026-11-15：world.pump() 处理到收件箱空：应用一批注入时回调（onDeviceEvent / onSerial）同步 send 的刺激是同刻追加，在同一仿真时刻、按发出顺序紧接着生效，CPU 之后才再执行（断电回调里立即上电曾被关电快进推到终点）；同刻追加最多 MAX_FOLLOW_UP_DEPTH = 64 代，超过是回调反馈环，SIM_STIMULUS_LOOP 失败。runPort 与 PHASE 不变（HOST_CONTRACT §5.2）。

2026-11-13：drive/wirePull 带可选 owner（设备 IO 用实例 id）；同网的外设驱动独立记录，释放/断电只移除自身。外设互相强驱动冲突或相反拉电平报 SIM_PIN_CONTENTION，不用最后写入者覆盖。MCU 侧与外设侧的既有电平优先级保持不变。

McuPort 的数字记录检查可选 digitalPin 能力：AVR A6/A7 等模拟专用脚的驱动、上拉与数字观测返回 SIM_PIN_NOT_DIGITAL；模拟输入单走 adcPin。

2026-11-10：UartLink 发送队列使用头游标并摊还压缩；背压不消费字节，波特率与 reset 后在途回调保留原节拍，不改变其它总线。

2026-11-10：circuit.stopOnFailure 可选启用检查点失败即停；单条 expect.stopOnFailure=false 保留后续完整运行事实。at 在同刻 observe 探针读完后、input 前停止；window 保留原 firstAt/sample 语义，到窗末采完才请求停止。McuPort.stop + 会话 onStop 正常收尾，结果带 stoppedBy='check-failed'/stoppedAtUs；不丢失 probes 或误执行下一步刺激。

2026-11-15：SPI 总线按时钟线 SCK 归属，MOSI 可选。只读 SPI 器件（MAX6675、MAX31855）没有 MOSI 脚，过去 spiFor(port, mosi, sck) 与引擎的 spiIndex(mosi, sck) 要 MOSI 才认总线，连接口级都挂不上；现在 port.spiBus(sck, mosi?) / hw.spiIndex(sck, mosi?)。

2026-11-15：观测补读（HOST_CONTRACT §4.1 clock）。McuPort.nextInputDueUs() 只看输入阶段的定时器；observeBefore(us) 按各自时刻（nowUs() 临时是定时器自己的时刻）触发早于 us 的观测阶段定时器，碰到输入阶段就停，停止后与 fireDue 同一规则；
retarget 带上阶段。runPort 对上电且 hw.observeAcross 的端口（esp-emu）只按输入定时器、时间片边界与终点切步：观测不截断 CPU 批次，由引擎在批后补读。其余引擎不变。

2026-11-16：UartLink.fromMcu(byte, startUs) 带起始位时刻（软串口取下降沿、AVR 发送器取到达减一帧、send 排期取上线时刻），设备的 io.uart 回调第二个参数收到它（RS-485 的 DE 门控据此判断字节途中 DE 是否变过）。软串口过去在停止位中间（9.5 位）采样完就交付，与本文件“停止位结束时到达”的约定和硬件 USART 不一致；现在停止位中点采样后重开起始位检测（手册的提前起始位检测），字节在起始位 + 10 位交付，mcuSending 从起始位下降沿到交付为真。

2026-11-20：io.softApPeer 把虚拟手机（wifi-client）挂到端口的 port.softAp（固件自己开的软 AP），帧按设备供电门控，软 AP 事实不门控。
2026-11-16：Wi-Fi 空口 wifi-air.mjs。wifi-ap（io.wifi）是热点，站点是固件（端口 wifiLink）或电路里的 Wi-Fi 模组（io.wifiStation）；模组站点的关联与 DHCP 在这里（与 esp-emu 软 AP 同判据、同地址），热点与模组之间的帧同刻排队投递（两边都同步应答，直接调用会重入 TCP 发送状态）。能力 = 引擎能力 + 电路里设备 provides 的能力。

> L2 | 父级: ../AGENTS.md

动态总线门控由 `bus-gate` 和目标设备的 `gatedBy` 声明。`createWorld` 先建立门控，再绑定受控外设。I2C 隔离事件会从进行中的事务移除对应从设备，不合成 STOP。SPI 隔离重新计算逻辑片选并释放 MISO。供电恢复后仍由新的真实总线操作决定设备响应。

`I2cBus.attach` 返回该端点的改址函数：只改这个端点（器件自己的地址寄存器），不判冲突，已开始的事务不中断。同一地址允许多个端点（真实总线如此：出厂同址的 ToF 靠 XSHUT 逐颗改址）；冲突是事务时刻的事实——connect 时有电且 accept 的同址端点多于一个：按开漏线与处理（写字节都收到、任一应答即 ACK，读字节取线与），经 onCollision 报 {address, write, devices}；世界（world.mjs）在每个（地址, 应答者）组合第一次冲突时发 device: null 的 i2c-address-collision 事件，并按地址 + 应答者汇总成 warnings（driver i2c-collision，code SIM_I2C_ADDRESS_COLLISION）。2026-11-22 以前注册期同址直接抛错（结果是 HOST_INTERNAL，固件一行没跑）。

成员清单
port.mjs: McuPort 与 runPort；虚拟网 net:<名字>（器件间不经 MCU 的连线，任何引擎都认，不回灌 MCU 输入；设备 drive 可带理想时刻转发波形）；via / capVia 声明外设到达固件的路径（结果里设备的 via）；引脚电平唯一算式 out ?? ext ?? wire ?? pull ?? null，onAnyPin（任意引脚变化）与 driven（MCU 是否在输出），MCU 侧驱动事实 mcu() 与其变化 onMcu()（无源器件据此分辨谁在驱动，不读回自己的驱动；外部驱动遮住电平时照样通知，关电整批释放 MCU 驱动时也通知），drivers() 整批上报同一时刻的几只脚（一次端口寄存器写入：逐只落定电平、全部落定后才通知 onMcu，关注者看不到逐位中间态；driverAt 是一只脚的批），仿真时钟上的定时器（after/at，固件运行途中排入即收紧引擎当前步；同一时刻按阶段 PHASE 排序：observe 观测 → input 输入与其余一切 → settled 窗首采样，不靠时间偏移），电源（关电释放 MCU 驱动、开电冷启动并重放外部输入；QEMU 经可选 transitionPower 等进程确认后才应用公共供电，其他引擎同步），引脚时间线，逻辑读取（answerRead/askRead：没有精确边沿的引擎把时序读取交给设备），所有进程内引擎共用的运行循环；总线活动括号（watchActivity/endActivity/touch：括号期间收到 I2C 地址头应答或 SPI 字节的设备，文字归属用）。runPort：CPU 不执行（port.executing() 为假：MCU 关电，或引擎声明 CPU 停住 hw.halted?.()，ESP 族深睡）时不按 3 ms 时间片切，直接走到下一个定时器或终点（每个定时器仍在自己的时刻按 PHASE 触发；关电时 avr/rp2040/esp-emu 的 idleTo 都只把时钟推到目标）；按墙钟配速（realtime）时照旧切片，运行中注入在下一片边界生效；没有终点也没有定时器时走一片并让出。clock(pin, {hz, dutyPct, source}|null) / clockOf / onClock 登记硬件外设在脚上输出、引擎不逐沿回放的方波（ESP 替身的 I2S BCLK/WS），不进电平算式，关电撤销。onLifecycle / lifecycle 是固件生命周期事实的出口，replayInputs 把外部输入交给刚启动的固件（冷启动与深睡唤醒）。
wifi-air.mjs: Wi-Fi 空口 wifiAir(port)：ap(config, onFrame) → send（send.power 标出热点有没有信标）、station(onFrame) → {join, leave, send, lease}；按目的 MAC 投递，模组站点的帧同刻排队；MODULE_LEASE（esp-emu README：192.168.4.2 / 192.168.4.1 / 24）。
rf-air.mjs: 无线/红外零轮询闭环空口 rfAir(port)（同时设 port.rfAir）：ook（315/433 MHz ±2 MHz 同频载波耦合）、ir（红外载波包络 + NEC 解码帧通知）、nrf24（2.4 GHz ESB 闭环收发、hasPeers 区分单/双器件与同步 auto-ACK / ACK 载荷返回）、lora（通用 Sub-GHz 广播信道 attach/broadcast/peers，同刻或延时排队投递，供 sx127x 挂载）；断电节点不收不发、不自回环。
bus.mjs: I2cBus（事务 + 监听；同址多端点，事务时刻按应答者判冲突、开漏线与、onCollision 报告；设备可用 accept(write) 拒绝地址头，如测量未完成的读头）、SpiBus（一条总线 = 一根 SCK，片选决定谁听；字节是线上顺序，引擎随字节给出 mode、duplex（MISO 是否交回固件）与可选的 mosi 引脚（ESP 族固件此刻的 MOSI），每个外设经 heard 听到自己 MOSI 脚上的字节（没接 null），被选中外设的 seen 在 MISO 定下后看到完整事实；select 把片选变化交给位流解码）、UartLink（MCU 到外设广播：有 USART 时序模型的引擎在停止位结束时调 fromMcu，只知道“写了哪些字节”的 ESP 替身走 send，按波特率逐字节排期、线忙时紧接上一个字节、关电与复位切断；外设到 MCU 按字节时间节拍喂入：缺省在字节开始上线时交给自带接收时序的接收端（位级软串口、avr8js），atStop 在停止位结束时交给拿到即收到的接收端（ESP 替身），线空闲后从写出时刻起算、墙钟迟到最多补 maxLagUs）。
wires.mjs: 把引脚解析成总线；硬件外设走事务，同一组引脚上的位翻转（shiftOut、软件 SPI、SoftwareSerial）走位流解码并汇入同一条总线，设备不区分两者。spiFor(port, sck, mosi?) 按 SCK 找硬件总线（给了 mosi 还须是该外设的 MOSI），否则是这根 SCK 的软件总线；位流 SPI 按外设逐个解码（自己的片选与 MOSI 脚）；声明了 clock {cpha: 0 | 1 | 'cpol' | 'inv-cpol', cpol: 0 | 1 | 'auto'} 与 next() 的外设在 miso 脚上逐位驱动（支持同采样沿模式对 [0, 3]/[1, 2]，一个时钟周期 = 前沿 + 随后的后沿，片选时 SCK 停在非空闲电平留下的边沿不算），片选释放即高阻。
circuit.mjs: 电路数据合同；校验并规范化 devices/stimuli/expect/probes/observe（参数规格逐项校验，设备定义的 checkParams 管跨参数约束；动作刺激按设备定义的 validate[动作](args, params, pins) 校验，set 以外的动作都有这项声明；设备定义 files 声明的文件参数经 media.mjs 按宿主 mediaRoots 解析并读出，刺激带 files（字节），没给根目录即拒绝；expect 与 probes 的目标是 device、MCU pin 或屏上文字 text（'*' 或设备 id），三种时机：结束时、at 时刻、from/to 时间窗，断言另需 mode 与算子，探针不许带），
  非法电路（at 与时间窗混用、缺 mode、from > to、没有算子、带算子的探针、device/pin/text 不是恰好一个、设备声明的动作参数校验不过）在固件启动前失败。
media.mjs: 场景文件边界：mediaRootsOf（宿主 mediaRoots → 真实路径，不合法报 USAGE）、mediaFile（UNC/设备路径先拒绝，realpath 解开 ..、符号链接与 junction 后必须落在某个根之内、是普通文件，读出字节）；没配置根目录时一律拒绝（fail closed）。
world.mjs: 装配层；动作调用为 actions[动作](args, files)；创建世界时初始化 port.rfAir = rfAir(port) 并在 io.rfAir 上按本设备供电门控暴露 ook/ir/nrf24/lora 空口；SPI 器件按 SCK 挂总线、片选决定事务，MOSI 可选（没接时收到 null，接在 MCU 不驱动的线上时收到那条线的静态电平），只有接了 miso 才把字节交回 MCU（没接时照收 MOSI，MCU 读到空闲电平）；设备 level 取到达路径与设备定义上限（总线监视器 interface）中较低者；实例化设备、刺激时间线、运行中注入（send 排队；pump 处理到收件箱空，回调同步追加的刺激同刻按发出顺序生效，最多 MAX_FOLLOW_UP_DEPTH 代，超过 SIM_STIMULUS_LOOP）、设备供电（开关 且 供电来源）、事件合并发布（33 ms；每个设备建好后的第一个窗口先发布一次初始内容）、MCU 引脚观测（pins.mjs）、断言调度（at 断言在该时刻的输入之前读；时间窗是 [from, to)：窗首在 from 的输入之后、窗末在 to 的输入之前，按 every 采样并在窗口开着时随目标变化补采：设备发事件、引脚边沿；只读目标 state()）、探针（只按时间网格记值，与断言同一次序）、最终报告（含 level/via）；屏上文字的 text 目标与结果 text（端口有文字层且链接审计确认可观测时 level library，否则 TEXT_UNOBSERVABLE）。端口的生命周期事实（firmware-restart、deep-sleep、sleep-skip）原样发成 device: null 的事件。
pins.mjs: MCU 引脚观测；每只被观测的脚是与设备同形的只读单元（state 有电平、驱动、占空比、频率、边沿数及高低电平时长，浮空不计入时长；外设时钟 port.clock 登记的方波按参数报读数，peripheralClock 给来源），observe 里的脚（或 'all'）合并发布 kind 'pin' 事件（device: null，变化才发，快于发布间隔的 PWM 按占空比/频率去重，周期信号停下前持续回看）。
  unsupported='report' 时接不了的设备不实例化、进 unsupported()，指向它们的刺激没有目标、断言 ok:null。不含具体设备或芯片知识。
serial-timeline.mjs: 串口时间线；按行切段、段时刻取首字符到达的固件时刻，拼接即 serial，最多 5000 段（truncated）；会话层在有 McuPort 时钟时记录，结果字段 serialTimeline。
i2c-pins.mjs: 引脚级 I2C 解码 watchI2cPins(port, sda, scl, bus)：按 SDA/SCL 电平解出起始、地址、写字节与停止，交给同一条 I2cBus，被寻址设备在应答位拉低 SDA；用于固件绕开 I2C 外设直接翻引脚的场合（arduino-pico 零长度探测）。
text-frames.mjs: 文字帧解码表 textFrameOps(port)（[ ] C E Y K X → port.text）；ESP 行协议与 RP2040 BKPT 通道共用，载荷逐字节相同。
text.mjs: TextScreens 文字层；图形库文字事实 → 文字段（文字、坐标、宽高、放大倍数、锚点、颜色；颜色不同不拼段），每个绘图面（固件里的图形库对象）的已画 / 已显示快照（带缓冲的面刷新时才显示）、覆盖重画、按 '*' 或设备 id 的可断言视图，事件 text / text-clear / text-shown（device: null）。
frame.mjs: encodeFrame、framePublisher（显存内容或面板开关变化才算新帧，事件带开关）、EdgeMeter（周期/占空比；相邻两个完整周期相差不到 3 倍才确认周期，单个间隔只是候选，开机毛刺加一次动作不算周期信号）。 EdgeMeter：信号已停（多于 3 个周期没有边沿）之后的一个孤立边沿不让旧周期复活。
duration.mjs: DurationMeter 按引擎边沿记录活动区间，供引脚、LED、switch-actuator 与扬声器发声段复用（一套名字：onCount/onMs/lastOnMs/longestOnMs/totalOnMs/lastOnAtMs/lastOffAtMs/intervals/intervalsDropped/timing；引脚为 totalHighMs/totalLowMs/lastHighMs/lastLowMs）；区间起止由使用者按自己的“工作”定义给出；intervals 最多 256 段，逐边沿发的事件用 withoutIntervals 去掉。
checks.mjs: 设备 / 引脚状态路径断言（路径读取器 statePathReader：观测声明的 absent 表里缺的键读作声明值，点值、时间窗与探针同一口径），算子查表（equals/near/min/max/matches/runs/changes），时间窗模式查表（always/never 记第一次违反、ever 记第一次满足；changes 记窗内每次变化的时刻、窗末判间隔与趋势），runs 判区间表的段数/时长/间隔；查不了的结果 ok:null + level 'unverifiable' + code；探针记录器（深拷贝记值、complete）。

架构决策
- 时间只有一个来源：引擎时钟。定时器到点才推进，设备不轮询。
- 周期↔微秒换算有浮点误差，比任何引擎一个时钟周期都小的差距算“已到”（TIME_EPSILON_US），否则调度会停在原地。
- 同一时刻“先观测、后输入”：步界上的观测是上一步的结束值，下一步在同一时刻的输入不会提前出现在里面（时间窗因此首尾相接、互不重叠）。次序由定时器队列的 (时刻, 阶段) 排序决定，与登记先后、引擎无关。
- 边沿可以带理想时刻（driverAt）：波形确定但到达主机有批次延迟时，用波形自身的时间，不用到达时间。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
