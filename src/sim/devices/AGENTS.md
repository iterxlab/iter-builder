# devices/

2026-12-05（Phase 5 Checkpoint 3 描述符与高频 IC 扩充）：新增 phase5-cp3-descriptors.mjs（mlx90614 SMBus+PEC、sgp41、bmi160/bmi160-spi、qmi8658/qmi8658-spi、pcf8575 16 位准双向口、pcf8563/sd3078 RTC、mcp3421/ads1110 stream ADC、bma250e、sths34pf80、tsl2584、rm3100/rm3100-spi、si5351、sc7a20h/sc7a20h-spi、mt6826s/mt6835 16 位 SPI 磁编码器、tpl0501 SPI 数字电位器），ms5xxx.mjs 新增 ms5803-01ba-spi 与 ms5803-14ba-spi，w25qxx.mjs 补入 W25Q80，audio/amp.mjs 补入 TPA3116D2/TPA3118 与 8002D。

2026-12-05（Phase 3 总装）：index.mjs 汇总接入 260 种设备类型（+11）：新增 Phase 3A（phase3-physical.mjs：`opto-coupler` 光耦隔离、`analog-conditioner` 运放/比较器/电参调理与 world/rf-air 闭环空口 OOK/IR/nRF24/LoRa）、Phase 3B（net/phase3-net.mjs：`can-bus.mjs`、`can-transceiver`、`sx127x` LoRa）、Phase 3C（phase3-ic-pack.mjs：`tca9548a`、`hc165`、`mcp3008`、`pcf8591`、`hlw8012`、`bl0942`、`ht16k33` 与 uart/described-engine `u24le`/`i24le`/`invSum8` 增量扩展）。
2026-12-05（Phase 2 总装）：index.mjs 汇总接入 249 种设备类型（+31）：新增 Phase 2A（rs485 autoDirection 与 sp485e/tp8485e/RS232 别名、uart/described-engine.mjs 声明式 UART 引擎与 modbus-meter/ndir-gas/mmwave-radar/dy-player/uart-sensor）、Phase 2B（described SPI 扩展、nsht30、icm20948/icm20948-spi 与 phase2-spi-companions）、Phase 2C（display/phase2-displays.mjs 12 块单/彩/墨水屏 + ST7789V2/ST7796S/GC9A01 flip-x、input/touch.mjs 电阻/电容触摸 xpt2046/ft6236/gt911）、Phase 2D（net/ethernet-lan.mjs、w5500、enc28j60）。
2026-12-04（Phase 2B）：described 引擎升级 5 项能力（spi-sensor 内联、spi.addrBytes: 2、spi.statusByte、i2c.pec: true、readLenFrom 与 gatePin），新增 nsht30 与 icm20948/icm20948-spi；新增 phase2-spi-companions.mjs 汇总导出 spiSensor 与 5 颗手写 I2C→SPI 伴生模型（bmp388-spi、ens160-spi、lis3dh-spi、mpu6500-spi、ms5611-spi）供 index.mjs 统一注册。

2026-11-22：I2C 同址器件按真实总线语义登记（不再注册期报 "address is already in use"）；vl53l0x / vl53l1x 的 xshut、vl6180x 的 gpio0(CE) 关断后地址回到出厂 0x29，改址不再有 address-conflict 事件，vl6180x 去掉恒为 0 的 addressConflicts 观测。

2026-11-16（uart-batch2）：uart/ 新增 esp-at（ESP8266 Non-OS AT 固件 Wi-Fi 模组）、serial-hmi（Nextion / TJC 串口屏，HMI 工程是电路数据）、rs485 / rs232 线路收发器（DE/RE 门控、截断与争用、Modbus RTU 从站）；output/ 新增 ook.mjs（rf-transmitter 按 rc-switch 规则解固件发的码、ir-transmitter 从载波解 NEC），input/ 新增 rf-receiver（按 RCSwitch::send 注入码）；io.uart 的字节回调带起始位时刻（第二个参数 startUs）；net/ 新增 station.mjs（模组里的 TCP/IP 协议栈）；设备定义可声明 provides（能力由电路里的设备提供：esp-at provides wifi，没有射频的 MCU 也能接 wifi-ap）。io.wifiStation(onFrame) 是模组站点的空口（../world/wifi-air）。

2026-11-15（generic-a）：A 层通用族。新增 digital-sensor（比较器/霍尔/施密特 DO，chip 定输出级）、touch-key（TTP223）、pir（BISS0001/AS312）、timing-relay（NE555 单稳态）；h-bridge 增加 drv8837、a4950、btn7960（IBT-2）、l298p-dir-pwm，真值表角色数据化，新参数 tied 声明接在电源轨上的控制输入。chip 参数取值与所覆盖型号的对照由 chipsBy 导出。

2026-11-15：新增 uart/ 子模块（at-modem、uart-bridge、uart-event、fingerprint 四个 UART 协议族模型）；io.uart 允许只接 rx（只发不收的模块），引擎按 RX 找硬件串口。

2026-11-15：unmodeled / ignored 按 HOST_CONTRACT §9.1 区分（命令表外的码与保留地址计 unmodeled）；SHT2x/HTU21D、SHT4x、SGP30、SGP40 命令按规格书典型执行时间完成（只给上限的保留上限）；MFRC522 MFAuthent 与 PN532 InDataExchange 对 MIFARE Classic 认证读写建模（卡在 input/iso14443a.mjs）；SGP40 0x202F、MH-Z19B 0x85 按实物证据建模，依据写在各文件头。

2026-11-13：described 引擎增加数据式数字/PWM/模拟引脚；PCF8574、MCP23017、PCA9685、MCP4725 已登记，输出可经 MCU 引脚与数字 net: 虚拟网接入。各芯片的未建模能力见描述文件和 README。

> L2 | 父级: ../AGENTS.md

成员清单
index.mjs: 按需懒加载注册表 DEVICE_TYPES（121 个模块、284 种设备，按 type 查件仅加载单个对应模块并校验 set 以外动作的 validate，全量遍历与 describeDevices 按固定次序补齐全部 284 种设备）与带语义版本的机器可读目录 describeDevices({descriptor?})；设备增删只改这张表。条目的 chips 是逐条对照规格书后由该模型覆盖的芯片型号（宿主按型号映射），不按名字相似声明。
define.mjs: 参数规格（int/num/oneOf/flag/address/any/text/orModel）、动作参数（actionArgs/actionValues/listOf/noArgs，JSON_TYPE 与 set 共用）、按参数覆盖多组型号的 chips + chipsBy（chipsByParam）、set 参数与状态观测声明（input/inputs/observe/observeInputs）、发布输出声明（publishes/publishedData，publisher 生成去重的 publish()），以及共用原语（dcSpi、playLevels）。
phase2-spi-companions.mjs: Phase 2B 手写伴生 SPI 汇总出口；导出 PHASE2_SPI_COMPANIONS（bmp388Spi、ens160Spi、lis3dhSpi、mpu6500Spi、ms5611Spi）与 spiSensor，供 index.mjs 统一接入。
reply.mjs: 请求-应答型 UART 器件共用的应答时刻规则 replyPort（端口安静一个字符时间后应答；io.uart(...).hostSending() 给出 MCU 正在发的字节），at-modem、esp-at、serial-hmi、uart-bridge、ld2410、ld2450、mhz19、winsen、pmsx003、dfplayer、aa-player、syn6288、vc0706 都经它应答；手册没给应答时延的器件不再各自取 1 ms 常数（HOST_CONTRACT §12.1）。
I2C 器件的 `io.i2c(address, peer)` 返回改址函数（器件写了自己的地址寄存器就调它，只改本器件的端点，不会被拒）；已开始的事务仍由原来应答的设备完成。同一地址可以登记多个器件：出厂同址、靠 XSHUT/CE 逐颗启动改址是真实用法，冲突只在事务时刻、同址器件同时应答时成立（world/bus.mjs，世界发 i2c-address-collision 事件并进 warnings）。

子模块
described/ - 描述文件驱动的 I2C / SPI 寄存器传感器：引擎（命令/应答、寄存器指针与字节流；SPI 支持 1/2 字节头与首字节状态回传，I2C 支持 SMBus PEC，读帧支持 readLenFrom 与 gatePin）、sht3x、nsht30、bh1750、tmp102、sht4x、sht2x、htu21d、hdc1080、ads1115、ads1015、ads1118、ads1256、ina3221、adxl345（另有 adxl345-spi）、adxl362、sgp40、ccs811、max30100、max31865（只走 SPI）、mcp9808、shtc3、max17043、max17044、ms5611（另有 ms5611-spi）、ms5803-01ba、ms5803-14ba、ms5837-30ba、ms5837-02ba、lsm6ds3、lsm6dso、l3g4200d（另有 l3g4200d-spi）、mma8451、mma8452、veml7700、opt3001、opt3002、max31856（只走 SPI）、mcp9600、mpl3115a2、bmp580（另有 bmp580-spi）、lps25h（另有 lps25h-spi）、lps35hw、icm20602、icm20948（另有 icm20948-spi）、mt6816、ad7793 描述文件，以及电路内联描述文件的 i2c-sensor / spi-sensor；适合与不适合的器件见 described/AGENTS.md
input/ - button、analog、digital-sensor、touch-key、pir、keypad、rotary-encoder、xpt2046、ft6236、gt911（touch.mjs）、dht、hcsr04、hx711、hx710a、hx710b、tcs3200、tcs34725、as5600、mt6701（I2C 与 SSI）、i2c-regs、i2c-monitor、spi-monitor、aht、am2320、ds18b20、lm75、lm75a、lm75b、tmp75、tmp275、bmp180、bmp388（I2C 与 SPI）、bmp280、bme280（I2C 与 SPI）、bme680、bme688（I2C 与 SPI）、scd30、scd40、scd41、sgp30、ens160（I2C 与 SPI）、tsl2591、vl6180x、ina219、ina226、ds1307、ds3231、max30102、lis3dh（I2C 与 SPI）、sc7a20、mpu6050、mpu6500（I2C 与 SPI）、mpu9250、hmc5883l、qmc5883l、vc0706、gnss、mhz19、winsen-gas、pms5003、pms7003、pms3003、pms5003st、ld2410（含 LD2410B/C）、ld2450（含 Rd-03D）、ir-receiver、rf-receiver、mfrc522、pn532、paj7620、max6675、max31855、w25qxx、sd-card、uart-peer
output/ - led、servo、ws2812、74hc595、buffer（74xx125/126 三态缓冲）、h-bridge、dc-motor、low-side-switch（N-MOS / NPN 低侧开关）、stepper-driver、uln2003-stepper、switch-actuator、timing-relay、ad9833（DDS 波形发生器）、rf-transmitter、ir-transmitter（ook.mjs）
display/ - ssd1306、ssd1315、ssd1309、sh1106（I2C 与 SPI）、st7789（含 ST7789V2）、st7796s、ili9341、ili9225、st7735、st7735s、gc9a01（含 mount flip-x）、ili9486、ili9488、ssd1327/ssd1327-spi、ssd1331、ssd1322、ch1115/ch1115-spi、uc8151、jd79667、st7920、uc1701（phase2-displays.mjs）、max7219、tm1637（两线 CLK/DIO 数码管）、ssd1680、hd44780（并口与 I2C 背板）、ht1621b
audio/ - speaker、i2s-amp（含 MAX98357A 的 SD_MODE）、i2s-mic、audio-amp（模拟功放控制脚）、wm8960（I2C 只写编解码器 + 可选 I2S 播放口）、dfplayer-mini、yx5300、jq-dy-player、trigger-player、syn6288
net/ - wifi-ap（虚拟局域网）、ble-central（虚拟手机）、ble-peripheral（虚拟外设 / 信标，固件做中心或扫描者时的对端）、mcp2515（SPI CAN 控制器 + 场景一侧的理想 CAN 总线）、nrf24l01、ethernet-lan.mjs、w5500（WIZnet 硬连线 TCP/IP SPI 以太网控制器）、enc28j60（Microchip SPI 以太网 MAC+PHY 控制器）
uart/ - UART 协议族：at-modem（AT 蜂窝模组）、esp-at（ESP8266 AT 固件 Wi-Fi 模组）、serial-hmi（Nextion / TJC 串口屏）、rs485（含 autoDirection、SP485E/TP8485E）/ rs232（线路收发器，Modbus RTU 从站）、uart-bridge（串口透传模组）、uart-event（语音/读卡/条码事件源）、fingerprint（EF01 指纹模组）、described-engine.mjs 与 described/（modbus-meter、ndir-gas、mmwave-radar、dy-player、uart-sensor），共用 at.mjs（V.250 命令行）

设备定义的形状
{ type, chips?: [规格书核对过的芯片型号], chipsBy?: {param, values: {参数取值: [型号]}}, level?: 上限, needs: [能力], provides?: [能力]（电路里有这台设备时世界层视为具备，如 esp-at 的 wifi）, pins: [必接], optionalPins?: [], variants?: {by: 参数名, pins: {取值: 接线}}, params?: {规格}, checkParams?(params) → 冲突说明 | null, actions?: [动作名], setParams?: {名: 规格}, observations: [{path, type, unit, requiresControlledClock?}], validate: {动作名: (args, params, pins) → 问题描述 | null}（set 以外的每个动作必填）, files?: {动作名: [引用宿主文件的参数名]}（世界层按 mediaRoots 读出，动作收到 (args, files)，files[参数名] 是字节；设备模型自己不读宿主文件）, create(io) → { state(), publish?(), power?(on), actions? } }
chipsBy 用于同一设备按参数（h-bridge、digital-sensor、stepper-driver、audio-amp、i2s-amp、rs485、rs232 的 chip，serial-hmi 的 model，at-modem、uart-bridge、uart-event、fingerprint、mhz19、winsen-gas、ld2410、ld2450 的 model，tcs34725 的 part）覆盖多组型号：一律由 define.mjs 的 chipsByParam(参数名, 型号表) 从型号表各项的 chips 导出，参数的每个取值都列出它覆盖的型号（没核对过文档的为空），chips 是它们的并集；宿主按型号选设备类型和这个参数，同一型号有多个取值时（L298P 的 l298n 与 l298p-dir-pwm）再按板上控制针区分。
level 是设备自己能给出的结论上限：总线监视器（i2c-monitor、spi-monitor）只看接口，写 'interface'，世界层取它与到达路径给出的 level 中较低的一个，目录里同样列出。
io.spi(peer) 的 peer：selected 由 cs 接线决定，select(on, us) 片选变化，byte(mosi|null, mode) 返回 MISO 或 undefined（不驱动），seen(mosi|null, miso|null, mode) 在 MISO 定下后看到完整事实（miso null = 这次 MISO 没交回固件）；字节都是线上顺序。
SPI 接线：sck 与 cs 是总线与事务，mosi 是否必接由设备自己的 pins 声明（只读器件不需要；没接时 byte 收到 null），miso 只在接了时把应答交回 MCU。
位翻转 SPI 的逐位 MISO：peer 另给 clock {cpha, cpol: 0 | 1 | 'auto'}（手册的移出/采样边沿）与 next()（下一个要移出的字节，undefined 不驱动，{value, hiz} 标出高阻位），世界层在 miso 脚上逐位驱动；next() 只是预看，同一字节随后照样经 byte() 交付，两者必须给出同一个值。
checkParams 只管参数之间的约束（如 DCS 彩屏的面板窗口必须落在所选显存内），由 world/circuit 在固件启动前调用；单个参数的范围仍写在参数规格里。
validate 由 world/circuit 在规范化刺激时执行（定时刺激与运行中注入都一样），params 是该设备已规范化的电路参数、pins 是它的接线，坏参数在调度前以 SIM_CIRCUIT_INVALID 失败（消息 `device "<id>" (<type>) action "<动作>": <问题>`），动作本身不再防御。set 以外的每个动作都必须声明（注册表加载时检查，缺声明即抛错）：读参数的用 define.mjs 的 actionArgs(规格表)（与电路参数同一套规格、值须是声明的 JSON 类型，数组用 listOf，动作里用 actionValues 取带缺省的值）或自写检查，不读参数的写 noArgs。
setParams 复用设备真实可写值的类型和量程，同一份规格负责目录导出和刺激校验；初始参数不能自动成为可写量。动态内联描述可按已规范化的设备参数生成 setParams 和 observations。观测字段使用真实 state 路径，精确时序数据用 requiresControlledClock 标记。宿主合同见 docs/HOST_CONTRACT.md §19。
已明确参数结构的动作可以使用 `actionArgs(specs, {describe: true})`，校验器从同一份规格生成 `argumentSchema`，目录按动作名导出为 `actionArgs`。DHT、SCD4x 在 `events` 声明固件读数事件支持按 `us` 判定时序（要求受控时钟）。
引脚组合随参数变化的设备（h-bridge 按 chip）把每种取值的接线写进 variants 交给目录，并在 create 时按数据表校验，不合规以 SIM_CIRCUIT_INVALID 失败。
io 是设备能看到的全部世界：引脚按接线名访问，所有回调受本设备供电门控（例外：io.handAfter 是手的定时动作，没电也在自己的时刻发生）。机械触点（按键、键位、编码器滑动触点）用 io.contact(引脚, 闭合电平 | null)：触点状态与供电无关地保存，没电时不作用在引脚上，设备再有电时世界层按此刻的状态重新接上，设备不在 power(true) 里自己重驱（HOST_CONTRACT §12 保持输入）。io.preciseEdges 与 io.answer(kind, 引脚, fn) 留给时序器件：没有精确边沿的引擎经逻辑读取拿答案。io.mcu(引脚) 给出 MCU 自己的驱动事实（输出、上下拉），io.onMcu(引脚, fn) 在它变化时回调（自己的驱动遮住电平时 onPin 不触发；一次端口写入整批落定后才回调）；无源器件（keypad）据此解算导通网，不把自己的驱动读回来。io.uart(baud, onByte(byte, startUs?)) 返回写字节的函数（startUs 是这个字节起始位上线的时刻，引擎给不出时 undefined）（tx 可不接：只发不收的模块，硬件串口按 RX 归属），它的 setBaud(rate) 只改本端发字节的节拍（设备自己重启后换波特率用，如 LD2410 的 0x00A1）；世界层不比对双方波特率。

架构决策
- 协议全部依据公开数据手册实现，文件头注明来源；不从任何 GPL 或专有代码移植（见 docs/CLEANROOM.md）。
- 控制器差异是数据：SSD1306/SH1106 的参数表、DCS 彩屏的显存几何与像素格式、舵机脉宽范围都不写成分支。
- 简单 I2C / SPI 寄存器传感器优先写描述文件（described/），只有描述文件表达不了的时序与协议才手写模型。
- 状态可断言：state() 必须 JSON 可序列化，大块数据带 sha256。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
