# output/

2026-12-04：新增 opto-coupler.mjs（PC817/EL817/TLP521/LTV-817/PS2501 1..8 通道光耦隔离器，手册 tonUs/toffUs 延时与集电极开路/上拉语义）；ook.mjs 新增 freqMhz 参数与 io.rfAir.ook/ir 零轮询闭环发射钩子。

2026-11-10：motor 预编译真值表固定输入角色，运行时按原行顺序匹配，不为每次边沿分配 Object.entries；电平、PWM时刻与驱动事件保持一致。

2026-11-21：新增 low-side-switch.mjs（N-MOS / NPN 低侧开关，gatePull、freewheel 必填）；dc-motor 的 m1/m2 改为可选针并收 tied（一端接在电源轨上），每端接线或 tied 二选一。

2026-11-15：motor 真值表角色数据化（in1/in2/en、dir/pwm、en1/en2、enable），模块加载时编成序号表，边沿路径仍不分配；新增 drv8837、a4950、btn7960、l298p-dir-pwm 与 tied 参数；timing-relay.mjs 新增。

> L2 | 父级: ../AGENTS.md

成员清单
led.mjs: led（亮灭、占空比、频率、时长；供电且引脚处在导通电平才亮）与 servo（脉宽、周期、角度，范围数据化），都从边沿计量得出；周期信号还在跑时按发布节奏回看，停下后发出稳态。
timing-relay.mjs: timing-relay，NE555 单稳态触发延时继电器板（TI SLFS022K §6.3.1）：触发（triggerLevel 缺省 low）即吸合，delayMs（必填）到点时触发已撤则释放、未撤则保持到撤销；定时内再触发不延长；悬空不算触发；断电释放。状态与 switch-actuator 同一套时长名字，变化时发 timing-relay 事件。
switch-actuator.mjs: 有源蜂鸣器、继电器、振动马达、MOS 开关负载、风扇的逻辑开关；必填有效电平，最短脉冲可选；状态与变更事件提供工作次数、时长、转换时刻及时钟来源。
motor.mjs: h-bridge 通用电机驱动（可选输出脚按真值表驱动逻辑电平：正/反/同轨制动/滑行高阻，接虚拟网再接 dc-motor）；TB6612FNG、L298N/L298P、DRV8833、DRV8837、Allegro A4950、IBT-2（两片 BTS7960/BTN7960 半桥，一半关断时另一端照样驱动）、L298P DIR/PWM 叠插板（板上反相器，不能制动）、RZ TA6586、TI L293D、HGSEMI 与 UMW L9110S 的引脚、偏置、型号（chipsBy）及真值表都是数据。L293D 每对使能须显式接线或用 tied 声明接在电源轨上，两家 L9110S 不合并；DRV8837 的 nSLEEP 片内下拉，不接即睡眠。每路输出 {direction, dutyPct, frequencyHz}，变化时发 kind:'motor' 事件。
low-side-switch.mjs: low-side-switch 分立低侧开关（N-MOS / NPN，源极接地）：gate 高导通、drain 拉到 0，低关断；gatePull down 时主控不驱动即关断、none 时栅极悬空报 conducting null；freewheel diode 时关断 drain 记 1（续流、电机 brake），none 时高阻（电机滑行）；栅极 PWM 的占空比与频率按边沿计量。只建逻辑电平，不建阈值、导通电阻、电气时间常数与尖峰。
dc-motor.mjs: dc-motor 带减速箱的有刷直流电机，近似模型；m1/m2 可选、一端可 tied 在电源轨上（低侧开关接法），每端接线或 tied 二选一；两端电平定驱动态（正/反/制动/滑行），输出轴转速一阶逼近目标、边沿间解析积分转速与圈数，PWM 平均成按占空比的转速；默认 TT 减速电机量级，不建负载与反电动势。
stepper.mjs: stepper-driver（STEP/DIR：A4988/HR4988、DRV8825、TMC2208/2202、TMC2224/2225、TMC2209/2226 独立模式、ATD5833、TB67S109AFTG、TB6560AHQ）；只建译码：使能/唤醒/未复位时 STEP 上升沿按 DIR 走一个微步，MS/MODE 电平按芯片表取细分（片内上下拉、ATD5833 三态），控制脚极性与 DIR 正方向逐芯片是数据，型号经 chipsBy 导出，tied（与 h-bridge 同一参数）声明接在电源轨上的 mode/控制脚，TB67S109 的 LLL 为待机，未定义组合不计步；位置、步数、步频按边沿计量，不建电流与失步。
uln2003.mjs: uln2003-stepper（ULN2003 + 28BYJ-48 一类四相单极步进）：IN1..IN4 高 = 该相通电，定子磁场取线圈矢量和（三相 = 中间相，对边抵消 = 无转矩）；只用手册的牵入 600 Hz / 牵出 1000 Hz 判定“确定跟上”，更短的组合记入路径，能按最短路径唯一收敛时位置确定（逐只写脚的中间态不影响结果），否则（快拍起步、线圈在确定跟上前释放、180° 反向）给出 positionRange 并计 unmodeled；位置以拍计、断电保留，不建失步动力学。
ws2812.mjs: WS2812/SK6812 灯带；按高脉宽解码，复位低电平才锁存，前缀更新保留尾部，坏脉冲丢弃到下次复位并计数。
ook.mjs: 发出去的码：rf-transmitter（FS1000A，freqMhz 缺省 433 MHz）按 rc-switch 2.6.4 的协议表与接收规则（4300 µs 分隔、60 % 容差、帧后间隔与帧前间隔相差 < 200 µs 才解、首选第一个解得出的协议并列出 candidates）解固件的 DATA 波形，并经 io.rfAir.ook 将实时载波耦合到同电路同频供电的 rf-receiver；ir-transmitter 从固件的载波边沿切出载波段（缺两个周期即结束）按 NEC 解码（25 % 容差，IRremote 4.7.1），载波频率取平均周期，并经 io.rfAir.ir 将载波包络与 NEC 解码帧耦合到同电路供电的 ir-receiver；rcWaveform（RCSwitch::send 的电平）供 rf-receiver 注入。
opto-coupler.mjs: opto-coupler 光电耦合隔离器（chipsBy 按 chip 覆盖 PC817/EL817/TLP521/LTV-817/PS2501），支持 1..8 通道（in/out 或 in1..in8 / out1..out8 及 net: 虚拟网）、activeLevel（high/low）、invert、openCollector/pullup 与各芯片手册典型 tonUs/toffUs 开关延时（滤除短于延时的毛刺），支持未接输入脚时由 set({channel, active}) 注入隔离输入，导出 published 遥测与完整 observations。
buffer.mjs: buffer 四路三态缓冲（74AHCT125/74HCT125/74HC125，oe:'high' 为 126）；OE 有效时 Y 跟随 A、无效与断电高阻，悬空 A 输出 null，未接 OE 视为有效；边沿按上游理想时刻转发，Y 接虚拟网 net: 再接下游器件。只建逻辑电平。
ad9833.mjs: ad9833 可编程波形发生器（AD9833 Rev. G，三线 SPI 模式 2 只写 16 位字）：控制字、B28 两字 / HLB 半字写 28 位 FREQ0/1、12 位 PHASE0/1，表 15 输出（正弦、三角、MSB、MSB/2）与 RESET/SLEEP1/SLEEP12，outputHz = mclkHz（必填）/ 2^28 × FREQREG；上电寄存器无效报 null；保留位、保留输出、B28 半字被拆、FSYNC 中途拉高、SPI 模式不是 2 计 unmodeled；output 事件发布波形、状态、频率、相位。
hc595.mjs: 74hc595 移位寄存器（74HCT595 同逻辑）；SHCP 上升沿移入 DS，STCP 上升沿锁存到 Q0..Q7，MR 低清零移位寄存器，OE 高输出高阻，Q7S 可接下一片或 MCU；count 片级联共用时钟。两时钟同一时刻上升锁存移位前内容，与时钟沿同一时刻变化的 DS 按旧电平采样，只在有精确边沿的引擎上判断。只看引脚边沿，硬件 SPI 字节事务到不了。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
