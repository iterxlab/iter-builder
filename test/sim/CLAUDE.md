# sim/

register-pins.test.mjs: PCF8574 准双向口/INT、MCP23017 GPIO/OLAT、PCA9685 实际 PWM 相位/OE、MCP4725 ADC 电压与缺失模式；含共享网络释放和断电。
register-pins.firmware.test.mjs: Adafruit 四颗设备库在 UNO 上真实编译仿真，GPIO/ADC 读回、错误地址与掉电 NACK，共 4 项（ITERB_E2E=1）。

> L2 | 父级: ../CLAUDE.md

成员清单
C3 替身调用形态代表（2026-11-29 精简）：器件模型由 UNO（avr8js 寄存器级总线）证明，ESP32-C3 半边测的是替身对 Arduino HAL 的接管加库在 ESP32 核心上的调用形态；chip-models、db-*、e3-*、published、register-pins、max*、mfrc522、pn532 里成对用例的 C3 半边只留每种形态一项（取最快的）：
  I2C 写指针、STOP 后 requestFrom 多字节读与三字节写 = db-light 的 OPT3001（空地址的写入 NACK 同在）；endTransmission(false) 重复起始读与零长度探测 NACK = db-magnetic 的 AK09911；
  SPI beginTransaction（SPI_MODE1，模型只认 1/3）= max31865；SPI 多字节 transfer(buf, n) 读回 = max31855；Serial1 上的 UART 器件（命令出、帧进）= published 的 PMS；GPIO 位翻转读（digitalWrite 时钟后 digitalRead 数据位）= e3-peripherals 的 HX711。
  没有 UNO 半边的 C3 用例（e3-closeout 的 ICM20689 与默认 HWSPI 拒绝）照留。
media-roots.test.mjs: 宿主文件边界离线回归：vc0706 frame 的 file 只读 mediaRoots 之内的文件（相对 / 绝对、调度前读出），.. 逃逸、根外绝对路径、指向根外的 junction 与文件符号链接（建不了时跳过并写明原因）、UNC/设备路径、没配置根目录都 SIM_CIRCUIT_INVALID，内联 data 不受影响；mediaRoots 不合法在构建前 USAGE。
i2s-clock.firmware.test.mjs: C3/S3 上 ESP_I2S 的通道状态机：800 个 8 kHz 采样按 I2S 时钟占 100 ms，BCLK 512 kHz / WS 8 kHz（peripheralClock）只在 enable 到 end() 之间，end() 不阻塞、重开照常（ITERB_E2E=1）。
ledc-tb6612.firmware.test.mjs: C3 上 ledcAttach(20 kHz)/ledcWrite 驱动 TB6612 两路的方向、占空比与频率（ITERB_E2E=1）。
action-args.test.mjs: 动作参数合同离线回归：set 以外的每个动作都声明参数校验；缺参数、类型不对、越界在调度前（电路刺激与运行中 send）以 SIM_CIRCUIT_INVALID 失败并点名设备/动作/参数，合法调用照常生效（i2s-mic、analog、button、keypad、rotary-encoder、max30102、vc0706、paj7620）；全部设备动作逐参数灌坏值，不在模型里崩溃。
hd44780-backlight.test.mjs: PCF8574 高电平背光的端口探测与输出锁存；复现真实 hd44780_I2Cexp 自动识别后背光关闭。
players.test.mjs: jq-dy-player、trigger-player、syn6288 离线回归（AA 帧与模式、IO 触发与组合选曲、TTS 帧/回传/解码/标记）。
players.firmware.test.mjs: UNO 手写 JQ8400/SYN6288 帧与 IO 触发驱动三台设备（ITERB_E2E=1）。
winsen.test.mjs: winsen-gas 各型号帧布局、模式切换、自动问答、故障位、钳位；mhz19 的 mhz16。
pms-variants.test.mjs: pms3003 24 字节帧与无命令、pms5003st 40 字节帧、PMS 系 chips。
gas.firmware.test.mjs: UNO 上 PMS Library 读 PMS3003、手写 ZE08 读主动帧与问答（ITERB_E2E=1）。
ld2450.test.mjs: ld2450 例子帧编码、上报节拍、单/多目标、区域过滤读回、配置模式外失败 ACK、rd-03d 命令 unmodeled。
ld2450.firmware.test.mjs: C3 上 HLK-LD2450 1.1.0 读上报帧（并按补码误读符号-数值坐标，测试同时钉住库读数与协议值）（ITERB_E2E=1）。
stepper-models.test.mjs: 步进驱动离线回归：uln2003-stepper 的线圈矢量和、按 28BYJ-48 牵入/牵出频率确定跟上的拍、Stepper 的 IN1,IN3,IN2,IN4 逐只写脚不改变结果、快拍起步与释放线圈给出范围并计 unmodeled、之后收敛、180° 反向、断电保留；stepper-driver 新芯片的细分表与使能极性、tied 跳线（MS 与控制脚）及其校验。
amp.test.mjs: audio-amp（PAM8403/PAM8406/TPA2005D1/LM4871 控制脚极性、上拉、悬空 unmodeled、启动时间）与 i2s-amp max98357a（SD_MODE 关断/声道/mix、tON、采样率范围）。
amp.firmware.test.mjs: UNO 上 digitalWrite / 一次 PORTD 写控制三颗功放，C3 上 ESP_I2S + SD_MODE 驱动 MAX98357A（ITERB_E2E=1）。
ad9833.test.mjs: AD9833 表 9–11 写序列、频率/相位换算、表 15 输出、RESET/SLEEP、上电未知与 unmodeled 情形。
ad9833.firmware.test.mjs: UNO 上 AD9833 0.4.5 与 MD_AD9833 1.3.0 同一 SPI 总线（ITERB_E2E=1）。
mt6701.test.mjs: MT6701 I2C 角度寄存器与锁存、EEPROM 编程与掉电保留、SSI 24 位帧与 CRC-6（长除法交叉核对）、位翻转、unmodeled 情形。
mt6701.firmware.test.mjs: UNO 上 MT6701-arduino 1.2.1 经 I2C 与 SSI 读角度与磁场状态（ITERB_E2E=1）。
bme688.test.mjs: BME688 与 BME680 的寄存器差异（variant_id、run_gas<5>、0x2C/0x2D、3.7 节换算式、量程、并行模式 unmodeled、SPI 分页）。
bme688.firmware.test.mjs: UNO 上 Adafruit BME680 2.0.6 经 I2C 与 SPI 走 BME688 路径（ITERB_E2E=1）。
devices.test.mjs: 外设世界离线回归：引脚电气、定时器、电路校验、能力门禁、每类设备的协议语义、ESP 行协议分帧、BLE 控制器、虚拟局域网。手动时钟，不需要固件与工具链。
device-description.test.mjs: 设备机器可读目录离线回归：公开 JSON、参数类型和量程、内联描述与组合输入、计划/实时校验、实际接线设备状态（按 variants 的缺省取值接线）、按参数覆盖多组型号的设备一律声明 chipsBy。
contract.test.mjs: 宿主合同离线回归：时间窗校验与采样（always/ever/never、事件补采、没走到窗末 = unverifiable）、unsupported='report' 的逐设备结论与 unverifiable 断言、整块电路接不上的计划、ok:null 不算失败、level/via、clock、firmware 指纹、墙钟引擎（假“QEMU”进程可控启动耗时）上跟随固件进度的注入不受启动耗时影响、esp-emu 的时间是 cycles() 的增量（双核相同）、run_until 提前返回 / 越过边界 / 不前进与模拟器停机（fault）、QEMU 仿真变体的 CPUFreq 取 IDF 启动频率（换频丢节拍的回归）、运行中注入的早到刺激排队与校验。
host.test.mjs: 宿主集成补齐离线回归：MCU 引脚观测（pin 事件、PWM 去重、'all'、未知引脚）与引脚断言、只读探针、显示帧面板开关、SSD1680 RAM 选项、LED 浮空不亮、按键板载上下拉、uart-peer、BLE 按句柄与属性表、构建属性合并。 扬声器 active 逐采样点求值与一段段声音的时长；EdgeMeter 停下后孤立边沿不复活。 BLE：128 位 SIG UUID 与短形式等价（五种写法都订阅到同一特征），目标找不到是结构化失败。
host.firmware.test.mjs: 宿主集成固件级证据（UNO）：只有板载 LED 的 Blink（pin 事件 + 引脚时间窗 + 探针 + LED_BUILTIN）、按键模块上拉、uart-peer 经 SoftwareSerial 双向、libraries/properties 透传、simCapabilities；ITERB_E2E=1 时运行。
cpu-trace.test.mjs: CPU 采样诊断离线回归：ELF 函数符号表（已定义、STT_FUNC、有长度，按地址排序）、PC 归属、环形缓冲只留最近 depth 次、各核最后 PC、热点占比与最近 PC。夹具现场生成。
audit.test.mjs: 链接审计离线回归：IDF ADC 驱动（adc_oneshot / adc_continuous）绕开 analogRead 替身；ELF 符号表解析、卡死规则、绕开替身时报错与警告的分界、芯片之间互不串扰。夹具现场生成。
hostlink.test.mjs: 替身逻辑层接管离线回归：I2C 写事务的数据字节 NACK 中止事务并回 [2, n]、地址 NACK 回 [1]；重复 PWM 写入保持频率、占空比和相位，IDF RMT 字节编码帧、同引脚帧排队、pulseIn 与 DHT 逻辑读取、第二路串口收发与节拍、UART0 引脚拒绝；屏上文字帧，RP2040 BKPT 通道与 ESP 行协议得到相同文字段、RP2040 家族的文字审计。
models.test.mjs: 外设模型离线回归：DS3231（日历进位、12 小时制、读缓冲、闹钟、温度、掉电）、MAX30102（FIFO 指针/溢出/回绕、读后清除、分辨率、温度、槽位）、h-bridge 三颗芯片真值表与 PWM、AVR EEPROM 预置与断电保持（手工汇编的小程序）。
avr-timer.test.mjs: AVR 定时器离线回归：Timer0/1/2 全部快速 PWM 模式的高电平计数（含反相、OCR=0、OCR=TOP）、相位修正对照、CTC 翻转（含 OCR=0）、OCF 置位时刻、写 TCNT 屏蔽匹配、OCR>TOP；上游偏差存证；手工汇编固件经 runAvr 在 D5/D6 的波形。
avr-startup.test.mjs: AVR 上电复位离线回归（engines/avr/startup）：各板卡熔丝换算出的 tTOUT + 起振周期（0xFF 低功耗晶振 16K CK + 14 CK + 65 ms、0xC6 满摆幅 258 CK + 4.1 ms、0xE2 内部 RC、CKDIV8、128 kHz 表与 RSTDISBL 注），保留与未建模组合 unverifiable；runAvr 复位期间不执行、世界照常走、关电再上电重新计时。
avr-startup.firmware.test.mjs: UNO 上 setup() 第一行的 I2C 探测得到上电 350 µs 内 NACK 的传感器的 ACK（不加 delay），boot.startup 的事实（ITERB_E2E=1）。
soft-uart.test.mjs: 位翻转串口（world/wires）离线回归：字节在起始位 + 10 位交付、带起始位时刻，mcuSending 到停止位结束，停止位中点之后的下一个起始位照样收到。
avr-usart.test.mjs: AVR USART 发送器离线回归（engines/avr/usart-tx）：字节在写入时刻 + 一帧（UBRR/U2X/数据位/校验/停止位）的停止位结束时到达外设，背靠背一帧接一帧（第二个留在 UDR、UDRE 为 0 时写入忽略），UDRE/TXC 置位时刻，7E2 + U2X 帧长，写 UCSRA 不抹 UDRE、写 1 清 TXC，TXEN 关不发；上游 avr8js 写入即上报的存证。
rp2040-uart.test.mjs: RP2040 PL011 发送离线回归（engines/rp2040 的 bindUartTx）：字节在写 DR + 一帧（IBRD/FBRD、WLEN/PEN/STP2）后到达，背靠背一帧接一帧，UARTFR 的 TXFE/TXFF/BUSY 跟着 FIFO，FEN=0 一级保持寄存器满时写入丢弃；上游 rp2040js 写入即上报、UARTFR 恒空的存证。
models.firmware.test.mjs: 外设模型固件级证据：ESP32-C3 上 OneWire + DallasTemperature 读两只 DS18B20（1-Wire 接管）；UNO 上 Adafruit RTClib、SparkFun MAX3010x、EEPROM 库、analogWrite 驱动 H 桥（D5/D6 快速 PWM 与 D3/D10 相位修正 PWM）；ESP32-C3 用例另需 ITERB_E2E_ESP=1。
firmware.test.mjs: 外设世界固件级证据：真实库编译的固件跑在 UNO、Mega、Pico、ESP32-C3/S3/经典上（Pico 与 ESP32-C3 同一段 GFX + U8g2 绘制得到相同文字段；ESP32-S3 上 GFX + ESP32Servo 卡在 attach 时 cpu 采样指到 ESP32PWM::checkFrequencyForSideEffects；含宿主合同：UNO 时间窗 + unsupported report + clock/firmware，ESP32-C3 的 level/via 与缺接管入口的逐设备报告；经典 ESP32 走墙钟，按键/回显跟随固件进度注入）；ITERB_E2E=1 时运行（npm run test:sim）。
sleep.test.mjs: 深度睡眠快进与固件重启事实、浅睡（C3 原生与四种如实停下）的离线回归（脚本化假模拟器）：主机接管（S3；C3 的 GPIO 唤醒与 esp_deep_sleep_try*）与原生睡眠（esp-emu 1.2.0 的 C3 定时唤醒：z 回 [0]、模拟器请求复位即唤醒、b 回 0、入睡路径 panic 是固件重启）两条路径；定时唤醒准时、睡着时模拟器不执行、唤醒复位后的 b/j 回复；睡眠中到期的刺激、时间窗断言、探针与设备事件快进与逐片推进逐项相同；GPIO 电平唤醒（之后变化 / 入睡时已满足 / 浮空不满足）、ULP 停在入睡时刻、触摸 inert；引脚保持；panic 后的重启原因与 esp_restart；QEMU 式端口对 z、b 回 0；关电结束睡眠。
sleep.firmware.test.mjs: 深度睡眠与浅睡固件级证据（ITERB_E2E=1；浅睡草图 esp_light_sleep_timer / esp_light_sleep_gpio / esp_light_after_deep）：C3 是 esp-emu 1.2.0 的原生深睡（ROM 打印 rst:0x5、睡眠长度按模拟的 RTC，盆栽固件同样原生），C3 的 GPIO 唤醒与 S3 由主机接管；C3、S3 每 30 分钟定时唤醒仿真 2 小时（5 行、RTC 计数递增、唤醒原因 TIMER、复位原因 DEEPSLEEP、墙钟数秒）；C3 深睡 GPIO / S3 ext0 按键唤醒与引脚保持；真实基准盆栽固件不再崩溃；崩溃固件的 panic 重启。
speaker.firmware.test.mjs: 扬声器“在响”固件级证据（ITERB_E2E=1）：UNO（Timer2 tone）与 ESP32-C3（LEDC tone）上 80 ms 提示音被时间窗 ever active 抓到、没有提示音的窗口失败，onCount / lastOnMs / longestOnMs 与 tone() 时长一致。
ble-uuid.firmware.test.mjs: BLE UUID 等价固件级证据（ITERB_E2E=1）：ESP32-C3 真实 BLE 库用 128 位定义 180D/2A37，宿主用 "2a37" 与大写完整 128 位各订阅一次都收到通知、键是 2a37/180d；不存在的 UUID 是结构化失败。
follow.mjs: 墙钟引擎驱动器 followFirmware(steps)：刺激跟着固件的串口输出与设备事件注入，最后一步满足即 abort('followed')，trace 顺序即因果证据；firmware/boards/contract 共用（node --test 会把它当无用例文件加载，无副作用）。
boards.test.mjs: 创客常用板矩阵（没有芯片分支的接管 DHT/pulseIn、Serial1 只跑 C3/S3/经典，ble/parlio 链接审计只留 C6 一份真实 ELF，C6 接 BLE 手机的能力判定在 capabilities.test.mjs；含 C3/S3/P4 固件 millis() 与仿真时钟一致，sketches/esp_clock；C3 Serial1 字节按波特率到达，sketches/esp_uart_tx；write 阻塞与 flush 时刻，sketches/esp_uart_flush）：Mega、Leonardo、ESP32 全系、XIAO RP2040；真实 FastLED、DHT、pulseIn、VC0706、MD_MAX72XX、SSD1680、并口 HD44780、I2S 在 ESP32 族与 Pico 上；接不了的组合与链接审计启动前失败；ITERB_E2E=1 时运行。
stm32-data.test.mjs: STM32 纯数据离线回归：芯片名归系列、时钟换算、GPIO 寄存器解码与监听过滤、平台描述改写、STM32duino 引脚名表、芯片没有的引脚在装配电路时 SIM_PIN_UNKNOWN。
stm32.test.mjs: STM32 固件级证据：Blue Pill 全外设矩阵、Black Pill 只留 GPIO/PWM/ADC/I2C、SPI + I2C 屏、HAL UART DMA 三块（含设备模型 NACK 的数据字节 endTransmission 3、读头 NACK requestFrom 0，官方 Sensirion SCD4x 与 Adafruit SHT4x 读数），Nucleo 板名引脚，CMake 夹具；ITERB_E2E=1 时运行，再设 ITERB_STM32_PRODUCT=<CubeMX 工程> 跑真实产品固件。
fixtures/cmake_f103/: 最小裸机 CMake 工程，验证 CMake 路线与寄存器级固件。
switch-actuator.firmware.test.mjs: UNO 与 ESP32-C3 上用真实 GPIO 固件计量 150 ms、350 ms 蜂鸣器和继电器工作时长；经典 ESP32 标记墙钟；ITERB_E2E=1 时运行。
models.firmware.test.mjs（X4）：UNO/C3 实际运行 Adafruit TSL2591、VL6180X、DHT sensor library 的 DHT11（i2c-regs 经裸 Wire 的读写证据在 firmware.test.mjs）。
qemu-storage.firmware.test.mjs: 经典 ESP32 的真实 Preferences 固件跨两次短掉电保留计数；复用同一初始产物的另一 run 从零开始，取消后清理临时镜像。
e3-libraries.firmware.test.mjs: SH1106 页缓冲、MPU6050 饱和、BME280 强制转换、AHT10/20 初始化边界、DS1307 BCD/NVRAM、INA219 标定，UNO 真库；ITERB_E2E=1 启用。
chip-models.test.mjs: TCS34725、AS5600、BMP388、ENS160、PAJ7620U2 离线回归：命令/寄存器语义、时序、物理量编码、中断、保留地址与手册未定义行为的 unmodeled、掉电 NACK；预期值按规格书独立计算。
chip-models.firmware.test.mjs: SSD1315/SSD1309/72x40 OLED（U8g2、Adafruit SSD1306）与 ST7789V3（Adafruit ST7789）帧与文字，TCS34725、AS5600、BMP388、ENS160、PAJ7620U2 各自最常用的 Arduino 库（版本钉死），只跑 UNO：读到注入值、写配置生效、错误地址与掉电；ITERB_E2E=1 启用，一次跑一个文件。
e3-peripherals.firmware.test.mjs: UNO 真实旋钮、HX711、4x3 Keypad、GNSS、ST7735/GC9A01、74HC595 与 TB6612；C3 只跑 HX711（GPIO 位翻转读的代表）；ITERB_E2E=1 启用。
tof.test.mjs / tof.firmware.test.mjs: VL53L1X、VL53L0X 的 I2C 数据锁存、定时、改址/复位和分银行校准离线回归，多颗同址 ToF 经 XSHUT/CE 逐颗改址共用总线与同址同时应答的总线冲突（开漏线与、i2c-address-collision、warnings），以及 SparkFun 1.2.12 / Pololu 1.3.1 的 UNO/C3 真固件用例、S3 五颗 VL53L0X（sketches/vl53l0x_xshut_five）逐颗改址与冲突报告（ITERB_E2E=1）。
hbridge-variants.firmware.test.mjs: UNO/C3 真固件经 TA6586、L293D、L9110S（HGSEMI/UMW）驱动虚拟输出网与 dc-motor：正反转、两种等输入行、PWM、L293D 使能、单设备断电/恢复；ITERB_E2E=1 启用。
stepper.firmware.test.mjs: UNO/C3 真 AccelStepper 1.64（DRIVER 模式）驱动 A4988 全步与 DRV8825 1/16：两次移动后的位置与步数，低有效 ENABLE 释放后不再计步；UNO 上 Arduino Stepper 1.1.3（IN1,IN3,IN2,IN4）与 AccelStepper HALF4WIRE 经 uln2003-stepper 转动 28BYJ-48（库写完最后一拍立即释放线圈时给出位置范围与 unmodeled，下一次确定跟上的拍收敛）；ITERB_E2E=1 启用。
ld2410.test.mjs: LD2410 离线回归（协议 V1.02）：基础/工程上报帧布局与 100 ms 节拍、门灵敏度与最远门判定、无人持续时间保持与 OUT、配置模式外的失败 ACK 与 0x00FE、各 ACK、0x0060/0x0064 越界失败与断电保留、0x00A1/0x00A2 在重启后生效。
ld2410.firmware.test.mjs: C3 真 MyLD2410 1.2.8 在 256000 波特率下读固件版本与参数、基础与工程帧、最远门 1 被拒、OUT 在无人时间后变低；ld2410c 型号的 MAC、光感辅助 OUT、重启后生效的 0.2 m 分辨率；UNO 的 SoftwareSerial 收不了 256000，不测；ITERB_E2E=1 启用。
ir-receiver.test.mjs: 红外接收 NEC 波形离线回归：引导码、32 位 LSB 在前与反码、结束位、108 ms 网格上的重复码、扩展地址、排队按键落在下一帧周期、断电取消、参数校验。
ir-receiver.firmware.test.mjs: UNO/C3 真 IRremote 4.7.1 解码标准 NEC（含两个重复码）与扩展地址；ITERB_E2E=1 启用。
dfplayer.test.mjs: DFPlayer Mini 离线回归：校验和算法、上电/复位初始化与 0x3F、初始化期间 Busy、先 ACK 后查询结果、播放/暂停/继续与 0x3D 播完、BUSY、循环、文件夹 FileMismatch、越界 FileIndexOut、校验错、睡眠、未建模命令；yx5300 的 8/10 字节帧、0x3F 时限、错误 8、0x22、0x17 unmodeled。
dfplayer.firmware.test.mjs: UNO/C3 真 DFRobotDFPlayerMini 1.0.6：带 ACK 的 begin 复位上线、查询、BUSY、播完上报与时长、缺曲目错误；UNO 上 MD_YX5300 1.3.1 驱动 yx5300（begin 的选卡落在初始化期内回忙）；ITERB_E2E=1 启用。
uart-harness.mjs: UART 协议模型离线测试的共用夹具（真实 McuPort + 外设世界，测试当 MCU 收发字节、上电前驱动引脚、运行中注入刺激）；没有用例。
reply.test.mjs: 应答时刻规则（devices/reply.mjs）离线回归：请求后安静一个字符时间才应答、主机正在发字节时等它收完、回显发完再等一个字符时间、墙钟式时钟下多个应答按调用顺序（旧的逐个相对定时器会颠倒）、cancel 与 afterSent。
at-modem.test.mjs: AT 模组离线回归：V.250 命令行（回显、V0、拼接、A/、CR LF 的 LF）、readyMs、自动波特率必须给 baud、TinyGSM SIM800 init 序列、SIM 锁与 CMEE 错误格式、注册 URC、文本短信 '> ' / Ctrl-Z / ESC / 331、来短信 +CMTI 与读/列/删、CNMI 未知计 unmodeled、CNMI <mt> 0/1/2/3（2 直送 +CMT 不存储）、<mode> 0 缓冲与 <bfr> 送出/清掉、+CSDH=1 详细头（+CMT/+CMGR/+CMGL，缺 smsc 计 unmodeled）、+CSCS 字符集换算与 PDU 模式 +CMT 计 unmodeled、Air724UG 空 <alpha> 与 A7670C 的 CNMI 限制、来电 RING/+CLIP/ATA/挂断、ATD、表外命令不应答、型号身份字符串。
at-modem.firmware.test.mjs: UNO SoftwareSerial 9600 真 TinyGSM 0.12.0（SIM800）：init、SIM、waitForNetwork 跟随场景、CSQ、sendSMS、+CMTI 与 +CMGR、来电 +CLIP 与 callAnswer/callHangup、唯一 unmodeled 是 +CBATCHK；不用库的 e8_sms_cmt：固件经 SoftwareSerial 读回的每条命令的回显与 OK 原样完整（旧的 1 ms 应答压在主机的 LF 上会乱码），AT+CNMI=2,2,0,0,0 收 +CMT 直送短信，ON/OFF 开关 D13 LED，不存储、无 unmodeled（TinyGSM 0.12.0 没有收短信 API）；ITERB_E2E=1 启用。
esp-at.test.mjs: ESP8266 AT 模组离线回归（esp-at + wifi-ap，引擎没有 wifi）：ready、模式未知 unmodeled、CWJAP 3/2/成功与 wifi-ap 看见站点、CIFSR、TCP 经虚拟 DNS 连 HTTP 主机（CONNECT/'>'/SEND OK/+IPD/CLOSED）、CIPDINFO、UDP 回显、DNS Fail、被拒 ERROR、CIPSTATUS、CIPSERVER 接 request、SSL unmodeled、AT+RST 与 UART_DEF、透传与 +++、busy p...、模式 3 网段冲突。
esp-at.firmware.test.mjs: UNO SoftwareSerial 9600 真 WiFiEsp 2.2.2：客户端经 ESP-01 取 HTTP 正文（init 序列全应答、192.168.4.2、+IPD 后 0,CLOSED）、WiFiEspServer 回答 wifi-ap 的 request；无 unmodeled；ITERB_E2E=1 启用。
serial-hmi.test.mjs: 串口屏离线回归：Program.s 上电字节、赋值与 get（0x70 / 0x71 有符号小端）、bkcmd 0–3 与返回码、表达式从左到右与文字追加、page/dp/sendme/init、global 跨页、click 事件代码、touch 0x65 与 printh、隐藏控件不响应、绘图 unmodeled、波特率。
serial-hmi.firmware.test.mjs: UNO 硬件串口 9600 真 Easy Nextion Library 1.0.6（TJC）：writeStr/writeNum 落到屏属性、readNumber 经 get 读回、两次 touch 触发 trigger1 翻转 LED 与 t0.txt；无 unmodeled；ITERB_E2E=1 启用。
transceiver.test.mjs: rs485 / rs232 / Modbus 离线回归：目录芯片别名与 autoDirection 缺省值、DE 低丢弃、字节途中 DE 变化截断、回显、RE 门控、争用、悬空 DE unmodeled、tied、Modbus 03/04/06/16 与 CRC、异常、别的地址、CRC 错、广播、数据率上限、rs232 透传。
transceiver.firmware.test.mjs: UNO 真 ModbusMaster 2.0.1（SoftwareSerial + DE/RE 一只脚）读写 Modbus 从站、无截断无争用；硬件 USART 上 flush 之后放开 DE 整帧上总线、不 flush 放开 DE 第一个字节截断第二个丢弃；ITERB_E2E=1 启用。
ook.test.mjs: 射频 / 红外发码离线回归：rcWaveform 的 RCSwitch::send 电平、12 种协议按 rc-switch 规则解回（协议 4 解不出、反相协议多一帧）、别名协议列 candidates、rf-transmitter 合成一次发送、rf-receiver 排队波形、NEC 解码（扩展地址、反码不符）与 ir-transmitter 的载波段与频率。
ook.firmware.test.mjs: UNO 真 rc-switch 2.6.4：发射被解出（协议 1 八帧、协议 6 九帧）、注入的协议 1/2 码被固件的 RCSwitch 接收端解出；真 IRremote 4.7.1 sendNEC（软件载波）被 ir-transmitter 解出地址、命令、重复码；ITERB_E2E=1 启用。
uart-bridge.test.mjs: 透传模组离线回归：连接型/广播型透传与 serial 事件、HC-05 KEY 高 38400 AT 命令表与 ORGL、设置掉电保存、STATE、HC-06 字节间隔 AT、HC-12 SET 40 ms 与退出时生效的波特率、E32 配置态读写参数与 SPED 波特率、型号外引脚加载失败。
uart-bridge.firmware.test.mjs: UNO SoftwareSerial 的 HC-05：KEY 高上电 AT 模式（38400）、断电再上电进数据模式（9600）、STATE 随手机连接、空中行双向；ITERB_E2E=1 启用。
uart-event.test.mjs: 串口事件源离线回归：table 帧表、表外事件号与缺帧表/缺波特率加载失败、RDM6300 帧（规格书例子校验 08）与重发/离场、GM65 尾缀必填、MCU 字节计 unmodeled。
uart-event.firmware.test.mjs: 只接模块 TX：UNO SoftwareSerial 收语音模组的项目帧（D13 时间窗断言）、Mega Serial1 只接 RX1 收两张 RDM6300 卡；ITERB_E2E=1 启用。
fingerprint.test.mjs: 指纹模组离线回归：包格式与 Adafruit VfyPwd 帧、begin 序列（ReadSysPara 16 字节）、录入/搜索/陌生手指、合并失败与图像质量、库维护与索引表、口令、地址/校验/未建模指令、WriteReg 波特率与掉电保留、上电 0.1 s 与处理时长、WAK。
fingerprint.firmware.test.mjs: UNO SoftwareSerial 57600 真 Adafruit Fingerprint 2.1.4：verifyPassword、getParameters、无手指、已录手指命中页号与得分、陌生手指 09、录入 id 9 后命中；ITERB_E2E=1 启用。
mcp2515.test.mjs: MCP2515 离线回归：复位值与 xEh/xFh 别名、x 复位值与 OST 内 SPI 的 unmodeled、配置模式专属寄存器、BIT MODIFY 阴影寄存器、位时序（mcp_can / arduino-CAN 的 CNF 表、BTLMODE）、帧位数（手算全零帧与长除法 CRC 参考实现）、TXREQ/TXnIF/INT、TXP 优先级、仲裁 MLOA 与单发、ABAT、滤波器/掩码/数据字节过滤/FILHIT、READ RX BUFFER 清标志、READ/RX STATUS、BUKT 滚存与 RXnOVR、模式等发送、环回、只听、睡眠唤醒、RXnBF、frame 动作校验、位速率容差。
mcp2515.firmware.test.mjs: UNO 硬件 SPI 真 mcp_can 1.5.1：500 kbit/s @ 8 MHz、掩码/滤波器、标准与扩展帧发送（state.sent）、注入帧经滤波器收到（一帧被滤掉）、INT 脚、环回读回；ITERB_E2E=1 启用。
mfrc522.test.mjs: MFRC522 离线回归：SPI 读写约定与复位值、CRC_A、无卡 25 ms 定时器超时、REQA/WUPA 与 ATQA、单/双级联防冲突与 SELECT、按已知位的 RxAlign 应答、不 HaltA 时隔次可见、HLTA 进 HALT、天线关、NRSTPD 硬掉电、换卡、未建模命令。
mfrc522.firmware.test.mjs: UNO 真 MFRC522 1.4.12：VersionReg 0x92、空场 25 ms 超时、4 字节 Classic 1K 的 UID/SAK/类型名、HaltA 后 REQA 不应答而 WUPA 应答、换上 7 字节 Ultralight；ITERB_E2E=1 启用。
pn532.test.mjs: PN532 离线回归：描述与共用卡输入、状态字节与取帧规则、GetFirmwareVersion/SAMConfiguration、InListPassiveTarget（4/7 字节 UID、SENS_RES 字节序、放着不动的卡隔一次 REQA 再选上、等卡时卡进场）、ACK 中止关场、新命令顶替、NACK 重发、语法错误帧、链路错误不回 ACK、有限次重试用完 unmodeled、P70_IRQ、RSTPDN。
pn532.firmware.test.mjs: UNO 真 Adafruit PN532 1.3.4（I2C）：begin、固件版本 0x32010607、空场 200 ms 超时后下一条命令顶替、4 字节 Classic 1K 读两次（第二次多一次 ~5 ms 探测）、换上 7 字节 Ultralight；ITERB_E2E=1 启用。
described-harness.mjs: 描述文件离线夹具（手动时钟外设世界，I2C write/read/readReg 与 SPI txn）；没有用例。
described-firmware.mjs: 描述文件固件驱动器（BOARDS、runSketch 到 "DP done"、numbers 取行数值）；没有用例。
descriptor-pipeline.test.mjs: scripts/descriptor-pipeline 账本与仓库一致（编译、chips、数据手册版本与 URL、单元/固件用例与 sketch、done 需 UNO 通过）与桌面对照行。
db-thermo.test.mjs / db-thermo.firmware.test.mjs: 温度族描述文件（MCP9808…）离线回归与 UNO 真实库固件（Adafruit MCP9808 2.0.2；ITERB_E2E=1）。
db-humidity.test.mjs / db-humidity.firmware.test.mjs: 温湿度族描述文件（SHTC3…）离线回归（图 7 数值例子、表 16 CRC）与 UNO Adafruit SHTC3 1.0.2 固件（ITERB_E2E=1）。
db-power.test.mjs / db-power.firmware.test.mjs: 电源族描述文件（MAX17043/MAX17044）离线回归与 UNO SparkFun MAX1704x 1.0.4 固件（ITERB_E2E=1）。
db-ms5xxx.test.mjs / db-ms5xxx.firmware.test.mjs: MS5611、MS5803-01BA/-14BA、MS5837-30BA/-02BA 离线回归（AN520 CRC 例题、手册例题正向换算、PROM、OSR 时间、ADC 读 0、各二阶分支往返一个 LSB 内）与 UNO 真实库固件（Tillaart MS5611 0.5.2、SparkFun MS5803-14BA 1.1.4、BlueRobotics MS5837 1.1.1；ITERB_E2E=1）。
db-st-mems.test.mjs / db-st-mems.firmware.test.mjs: ST MEMS 运动传感器描述文件（LSM6DS3、LSM6DSO、L3G4200D）离线回归与真实库固件（Adafruit LSM6DS 4.7.4：LSM6DS3 UNO、LSM6DSO 经 LSM6DSOX 类 UNO；Pololu L3G 3.0.0 UNO；ITERB_E2E=1）。
db-motion.test.mjs / db-motion.firmware.test.mjs: 运动族描述文件（MMA8451Q、MMA8452Q）离线回归与 UNO 真实库固件（Adafruit MMA8451 1.2.3、SparkFun MMA8452Q 1.4.0；ITERB_E2E=1）。
db-light.test.mjs / db-light.firmware.test.mjs: 光照族描述文件（VEML7700、OPT3001/OPT3004、OPT3002）离线回归与真实库固件（Adafruit VEML7700 2.1.6 UNO；ClosedCube OPT3001 1.1.2 UNO/C3（C3 只留这一颗），并在 UNO 上驱动 opt3002 读原始指数/尾数；ITERB_E2E=1）。
db-thermocouple.test.mjs / db-thermocouple.firmware.test.mjs: 热电偶转换器族（MAX31856、MCP9600）离线回归（表 2/3 码例、时序、范围钳位、阈值迟滞与中断锁存、OVUV/开路、滤波、突发）与真实库固件（Adafruit MAX31856 1.2.7 UNO 硬件+软件 SPI，Adafruit MCP9600 2.0.4 UNO；ITERB_E2E=1）。
db-pressure.test.mjs / db-pressure.firmware.test.mjs: 气压族描述文件（MPL3115A2、BMP580、LPS25H、LPS35HW）离线回归与真实库固件（Adafruit MPL3115A2 2.1.2、Adafruit BMP5xx 1.0.3、Adafruit LPS2X 2.0.6、Adafruit LPS35HW 1.0.6 在 UNO；ITERB_E2E=1）。
described-spi.test.mjs: 描述文件 SPI 离线回归：adxl345 与 adxl345-spi 同一寄存器脚本读出与 state 相同；头字节位声明、MISO 驱动规则、unmodeled（没有 MB 的多余字节、SPI 模式不符）、3 线模式、掉电、SPI 声明编译检查。
described-spi.firmware.test.mjs: UNO/C3 真 SparkFun ADXL345 Arduino Library 1.0.0（硬件 SPI，SPI_MODE3）读 adxl345-spi：范围/全分辨率/速率、DATA_READY|Watermark|Overrun 与读清、两组加速度、偏移寄存器；ITERB_E2E=1 启用。
command-timing.test.mjs: 命令在规格书典型执行时间完成：SGP30 表 10 Typ. 列与 tSR 典型 0.4 ms；SCD4x 手册只给上限：没人访问时在上限完成，上限之内的读头 / 新命令按已完成处理并计 unmodeled（atUs、maxUs），单次测量当场出结果，stop 写明的 500 ms 内仍 rejected busy。
unmodeled-counting.test.mjs: HOST_CONTRACT §9.1 计数规则：mhz19、pms5003、ld2410、aht、scd30、scd40、sgp30、tsl2591 收到命令表外的命令码或保留地址时计 unmodeled 并发事件，手册定义的不受理（忙、校验错、写只读）仍计 ignored。
published-outputs.test.mjs: 发布输出合同离线回归（另有 TCS3200 OUT 高低电平宽都正好是 500000/f 的波形核对）：带 published 的观测每台设备一种事件、有说明、路径不重复；发布数据正好是这些路径的当前值；TCS3200/SCD30/MH-Z19/PMS/LD2410/DFPlayer 由固件改动的输出逐次发布、不变不重发。
published.firmware.test.mjs: 真固件驱动的发布输出：UNO 上 SparkFun SCD30 1.0.20（间隔/海拔/气压、连续测量开关、读出）、AlashMHZ19 1.0.0（量程/ABC/零点校准/读数）、PMS Library 1.1.0（被动模式/被动读/睡眠；UNO 与 C3，C3 是 Serial1 UART 器件的代表），UNO 上 TCS3200（选择线、OE、OUT 频率；pulseIn 标定：关中断时等于半周期（−1..+2 µs），开中断只会因 Timer0 溢出中断偏短；ESP 引擎没有精确边沿，接不了）；每个发布事件正好是声明的路径，最后一个等于最终 state；ITERB_E2E=1 启用。
sketches/: 上述固件的 sketch，每个文件头说明它验证什么。
buffer.test.mjs: 三态缓冲与虚拟网 net:：OE 有效/无效/断电、126 高有效、悬空输入；虚拟网不回灌 MCU；ws2812 经缓冲解码（位翻转与 ESP RMT 两条路径）。
low-side-motor.test.mjs: 低侧开关带一端 tied 在电源上的 dc-motor：栅极高导通 / 低关断（drain 0 / 高阻）、正反接、gatePull down / none、续流二极管 brake 与无二极管 coast、PWM 占空比与按占空比（或滑行加权）的稳态转速、断电、tied 与必填参数校验、目录合同。
low-side-motor.firmware.test.mjs: ESP32-C3 真固件 ledcWrite 20 kHz 39.84 % 驱动两只低侧 MOS（有 / 无续流二极管）带 dc-motor：LEDC 接管前下拉保持关断、开关管占空比与频率、两种稳态转速、占空比归零后 brake / coast 停转；ITERB_E2E=1 启用。
dc-motor.test.mjs: 直流电机一阶近似（t=τ 63.2%、反转、制动与滑行、圈数积分、电压比例、断电）与 H 桥输出脚真值表（TB6612FNG、TA6586、L293D、厂商限定的 L9110S），含 L293D 两路独立使能与高低轨制动、目录及 TB6612 PWM 经虚拟网的按占空比转速。
onewire-logic.test.mjs: ESP 上 1-Wire 逻辑时隙（o 帧）：复位应答、上电 +85 °C 暂存器与 CRC、转换忙/完成按固件时间、按替身同一算法搜索两只探头、MATCH ROM 分别读、无模型引脚回 [0, 0]。
i2c-pins.test.mjs: 引脚级 I2C 离线回归：按 arduino-pico _probe 的开漏波形探测，有设备的地址在应答位读到低、没设备读到高，应答后放开 SDA，写字节逐个交给设备。
serial-timeline.test.mjs: 串口时间线按行切段、首字符固件时刻、跨批次半行、拼接即原文、段数上限 truncated。
button-timing.test.mjs: 真实设备世界的按键最短固件时间、长按、显式短脉冲、重按和掉电清场回归。
wave1-models-b.test.mjs: Wave 1B 外设模型离线与 UNO 真实库固件回归——MT6816（SimpleFOCDrivers 1.0.9 + Simple FOC 2.4.0）、AD7793（NHB_AD7794 1.2.1）、AT24C02..AT24C256（I2C_EEPROM 1.9.4，1/2 字节寻址、页写回绕、应答轮询、persist 断电持久化）、LPS35HW-SPI（Adafruit LPS35HW 1.0.6 硬件+软件 SPI）、LSM6DS3-SPI/LSM6DSO-SPI（Adafruit LSM6DS 4.7.4 共享硬件+软件 SPI）；离线用例默认运行，真实库固件用例由 ITERB_E2E=1 启用。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
