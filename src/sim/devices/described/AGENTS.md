# described/

2026-12-04（Phase 2B）：引擎新增 5 项协议与内联能力：spiSensor（type 'spi-sensor' 四线 SPI 内联描述设备）、2 字节 SPI 地址头（spi.addrBytes: 2，大端/小端 spi.addrOrder）、SPI 首字节同步状态回传（spi.statusByte）、SMBus PEC CRC-8（i2c.pec: true，poly 0x07 覆盖事务头与收发字节）、变长读帧（readLenFrom：支持 'header'/对象/表达式）与引脚门控应答（gatePin: {pin, activeLevel, pull?} 与 gate.active 引用）；新增内置描述文件 nsht30 与 icm20948（含 4-Bank REG_BANK_SEL 与 icm20948-spi），ms5xxx.mjs 新增 ms5611Spi（ms5611-spi）。

2026-11-20：busy 效果可带 bound: 'max'（手册只给上限、没写期间怎么回应）：上限之内来的命令照常执行并计 unmodeled {reason, command, atUs, maxUs}；sht4x 软复位 tSR、sht2x/htu21d 软复位用它。

2026-11-16（desc-batch1）：描述文件可声明 chips（数据手册覆盖的确切型号，进设备目录 chips）；按 scripts/descriptor-pipeline 逐芯片加描述文件，第一份是 mcp9808。

2026-11-15：SPI-only 描述文件（无 address）、多 SPI 模式、spi.onRelease、onSet、开关量物理量与位翻转读数据；第一份是 max31865。

> L2 | 父级: ../AGENTS.md

成员清单
pins.mjs: 描述式引脚驱动，数字强驱动与弱上拉/下拉、共享相位的 PWM、ADC 电压；pin.<name> 读真实网络，断电释放数字驱动与拉电平并取消 PWM，模拟脚回到模型未驱动基线 0 V。
pcf8574.mjs: TI SCPS068K；8 位准双向口、直读写字节流、开漏 INT，读/写清中断；不建模驱动电流与加速脉冲。
xl95x5.mjs: XINLUDA XL9535/XL9555 Rev 2.3；PCA9535 型成对寄存器（读写一字节后落到同对另一寄存器）、输入口读引脚、极性只改读数、配置位 1 = 输入（XL9535 高阻、XL9555 弱上拉）、开漏 INT 按口读清；不建模 4 µs 中断延时。
htu31d.mjs: TE HTU31D REV3；一字节命令（低位 X 不关心）：Conversion 0x40..0x5F 按 OSR 选表 5 时长（温度 + 湿度之和）、Read T&RH 0x00 / Read RH 0x10 / 序列号 0x0A 带 CRC（初值 0x00）、加热器开关、复位 15 ms 上限；Read Diagnostic 帧格式未写，计 unmodeled。
qmc5883p.mjs: QST QMC5883P Rev E；地址 0x2C、CHIPID 80H、01H..06H 低字节在前补码、09H DRDY/OVFL 读清、0AH 模式/ODR、0BH 量程/软复位；正常按 ODR、连续与单次按 1500 Hz 周期（手册没给 OSR 对时间的影响）；例程写的 29H 不在寄存器表，计 unmodeled。与 QMC5883L 寄存器表不同，不互为别名。
ak09911.mjs: AKM AK09911 MS1526-E-01；0x0C/0x0D、WIA 48H/05H、ST1/数据/ST2 读保护与 DOR、单次 7.2 ms 与连续 10/20/50/100 Hz、HOFL 按 |X|+|Y|+|Z|、熔丝 ROM 模式读 ASA、Hadj = H × (ASA/128 + 1) 反解；自检、禁止的模式切换计 unmodeled。
amg88xx.mjs: Panasonic Grid-EYE AMG8833（规格书 2011-08）；0x68/0x69、50 ms 上电、10/1 FPS 整帧更新、64 像素 12 位补码 0.25 °C、热敏电阻符号 + 绝对值 0.0625 °C、RST 标志 / 初始复位；中断引擎、睡眠待机、0x1F 滑动平均解锁计 unmodeled。
bma400.mjs: Bosch BMA400 Rev 2.3；0x14/0x15、CHIPID 0x90、睡眠 / 低功耗（固定 25 Hz）/ 正常（ODR 12.5..800 Hz 或数据源固定 100 Hz）、12 位补码 1024..128 LSB/g、drdy 读数据清、SENSOR_TIME 312.5 µs、软复位 0xB6；中断映射照存，中断引擎、FIFO、计步、温度、自检计 unmodeled。
mcp23017.mjs: Microchip DS20001952C；BANK=0 顺序 IODIR/IPOL/GPIO/OLAT/GPPU 和复位；BANK/SEQOP 其它模式与中断引擎显式 unmodeled。
pca9685.mjs: NXP Rev.4；16 路相位 PWM、PRE_SCALE、STOP/ACK 更新、全开/全关、OE 与输出结构；25 MHz 标称内部时钟，地址别名与外部时钟不建模。
mcp4725.mjs: Microchip DS20002039E；12 位 DAC 快速/寄存器写、状态读、工厂中点、掉电模式。EEPROM 写显式 unmodeled，不伪造持久化。
engine.mjs: 描述文件引擎；compileDescriptor 在固件启动前查出全部形状与引用问题，describedDevice 把内置描述文件变成 I2C 设备定义，describedSpiDevice 把声明了 spi 的描述文件变成四线 SPI 设备定义（同时有 I2C 的 type 加 -spi；没有 address 的只走 SPI，type 不变），i2cSensor（type 'i2c-sensor'）与 spiSensor（type 'spi-sensor'）是电路里内联描述文件的通用 I2C / 四线 SPI 设备。支持命令/应答（command）、寄存器指针（register）与字节流（stream），寄存器指针型支持 1/2 字节 SPI 地址头（spi.addrBytes/addrOrder）与首字节同步状态回传（spi.statusByte），I2C 支持 SMBus PEC CRC-8（i2c.pec），读事务支持变长读帧（readLenFrom）与引脚门控应答（gatePin）。
expr.mjs: 表达式层；字面量、引用（q. 物理量、p. 常量参数、r. 寄存器、l. 标签、c. 计数、w. 窗口捕获量、f. 字段、run. 运行器、reset.held、gate.active、pin. 引脚、cmd、arg、v、now、last）与从左到右的算子流水线，运算顺序即手册公式的顺序。
index.mjs: 出口；DESCRIPTORS（type → 描述文件）、sht3x/bh1750/tmp102 设备定义、MORE_DESCRIBED（其余内置描述文件设备，注册表一行展开）与 i2cSensor、spiSensor。
nsht30.mjs: 纳芯微 NOVOSENSE NSHT30 Rev 1.1；I2C 0x44/0x45、16 位命令与 CRC-8（poly 0x31、初值 0xFF）、单次（延展/不延展）、周期与 Fetch/Break、软复位、nRESET、加热器、状态字 0xF32D/0x3041 与序列号 0x3780/0x3682。
icm20948.mjs: TDK InvenSense ICM-20948 DS-000189 Rev 1.3；I2C 0x69/0x68 与四线 SPI（模式 0/3，衍生 icm20948-spi）；REG_BANK_SEL(0x7F) 四银行切换（Bank 0 WHO_AM_I 0xEA / PWR_MGMT_1 0x41 / 6 轴+温度+EXT_SLV_SENS_DATA；Bank 1 自检/偏置；Bank 2 量程与分频；Bank 3 I2C_SLV0 驱动片内 AK09916 磁力计 WIA2=0x09 与 0.15 µT/LSB 小端数据）。
sht3x.mjs: Sensirion SHT30/31/35（Datasheet SHT3x-DIS Version 7）；命令/应答 + CRC-8、单次（延展/不延展）、周期与 ART、Fetch、Break、软复位、nRESET、加热器与状态寄存器。
bh1750.mjs: ROHM BH1750FVI（Technical Note No.10046ECT01 Rev.C）；一字节操作码、积分窗口（照度均值）、MTreg 两段写、单次测量后掉电、H/H2/L。
tmp102.mjs: TI TMP102（SBOS397I）；寄存器指针、12/13 位左对齐补码与饱和、按字节更新的配置寄存器、连续转换 + 按 CR 休眠、关断与单次 OS、AL 比较器与故障队列。
sht4x.mjs: Sensirion SHT40/41/43/45（Datasheet SHT4x Version 7.3）；测量、加热与上电按表 5 典型值，软复位只有最大值 1 ms；一字节命令、不延展、忙时读头 NACK、数据读一次、加热器命令、序列号、软复位。
sht2x.mjs: Sensirion SHT20/21/25（Datasheet Version 5）与 TE HTU21D(F)（HPC199_3），同一 family() 两份数据；测量时间按表 7 / 性能表典型值，软复位与上电只有上限 15 ms；hold/no-hold、用户寄存器（0xE6 + 参数字节）、分辨率决定时间与量化、OTP 重载、软复位保留加热器、CRC 初值 0。
hdc1080.mjs: TI HDC1080（SNAS672A）；写指针 00h/01h 触发测量（onPointer）、测量中读头 NACK（nack.read）、按寄存器递增的指针、MODE 顺序测量、TRES/HRES 时间、ID 与序列号。
ads1x15.mjs: TI ADS1115（SBAS444E）与 ADS1015（SBAS473F），同一 family() 两份数据；MUX 差分/单端、PGA、单次 OS 与连续模式（新配置从下一次起生效）、补码钳位、12 位左对齐、阈值寄存器。
ina3221.mjs: TI INA3221（SBOS576C）；三通道分流/总线、AVG 递推平均、CT 决定的一轮时间、单次/连续/掉电、临界/警告/和标志、读 Mask/Enable 清标志与 CVRF（onRead）、ID。
adxl345.mjs: Analog Devices ADXL345（Rev. G）；DEVID、Measure 与 τ + 1.1 ms 首样、ODR、全分辨率/10 位、左右对齐、偏移、钳位、高速率最低位 0、DATA_READY/Overrun 读数据清除（onRead）；SPI 模式 3、R/W bit7、MB bit6、A5..A0，SPI 位（3 线模式）时 SDO 不驱动（adxl345-spi）。
max31865.mjs: Maxim MAX31865（19-6478 Rev 3）；只走 SPI（没有 address），模式 1 与 3（CPOL 按片选时 SCK 电平），A7 读写位、全地址自增与 7Fh 回绕、无效地址 FFh；配置寄存器的 VBIAS/自动/单次（CS 变高开始，onRelease）/清故障/50-60 Hz，自动与手动故障检测周期（D3:D2 读回进度），Callendar–Van Dusen 换算 + round(R/RREF × 2^15)、阈值故障 D7/D6、RTD LSB 故障位、过压 D2 与停更新（onSet），DRDY 脚；开路满量程 + 故障周期 D5、短路 0；VBIAS 关着的转换、自动模式下的 1-shot、形状不对的故障周期请求计 unmodeled。
mcp9808.mjs: Microchip MCP9808（DS20005095B）；寄存器指针不自增、13 位补码 TA 按分辨率量化与 TA<15:13> 比较位、tCONV 30/65/130/250 ms 连续转换、SHDN 保持、锁位与 TCRIT/TUPPER/TLOWER 写门控、ID 0x0054/0x0400；Alert 输出与 THYST 计 unmodeled。
shtc3.mjs: Sensirion SHTC3（Version 4）；16 位命令、延展/不延展 × 先温度/先湿度、测量中写头与不延展读头 NACK、睡眠只认唤醒（其余命令计 unmodeled）、唤醒与软复位 180 µs、ID 产品码位、CRC-8。
max1704x.mjs: Maxim MAX17043/MAX17044（19-4811 Rev 7）同一 family()；VCELL 125 ms 首次平均后每 500 ms、SOC（ModelGauge 输出直接注入）、CONFIG 的 SLEEP/ALRT/ATHD 与 ALRT 脚、快速启动、POR 命令；VERSION 值与 POR 不应答计 unmodeled。
ms5xxx.mjs: TE MS5611-01BA03（06/2017）、MS5803-01BA（08/2017）、MS5803-14BA（DA5803-14BA_005）、MS5837-30BA（REV C6）、MS5837-02BA01（07/2017）同一 family()；一字节命令（复位 0x1E、D1/D2 按 OSR、读 ADC 0x00、读 PROM 0xA0+2k），PROM 取手册例值 + AN520 CRC-4（MS5837 在第 0 字高 4 位），转换时间按 ADC 表（02BA 只有最大值），ADC 未转换/重复读/转换中读回 0；物理量反解一阶 + 二阶补偿（含 √ 闭式根，按手册整数向下取整瞄准）；转换中读 ADC/再发转换、复位前读 PROM 计 unmodeled；另导出 ms5611Spi（ms5611-spi，四线 SPI 模式 0/3，与 I2C 共享 PROM 与反解算法）。
lsm6ds.mjs: ST LSM6DS3（DocID026899 Rev 4）与 LSM6DSO（DS12140 Rev 2），同一 family() 两份数据；I2C 与四线 SPI（模式 0/3，bit7 R/W、bit6..0 地址，IF_INC 自增，SIM 3 线不驱动 SDO，衍生 lsm6ds3-spi / lsm6dso-spi）；WHO_AM_I 69h/6Ch、ODR/FS 表与灵敏度、温度（16 / 256 LSB/°C，25 °C 为 0）、XLDA/GDA/TDA、BDU 按寄存器对、SW_RESET；FIFO、嵌入功能、中断、BLE、轴使能/DEN、滤波与功耗模式计 unmodeled。
l3g4200d.mjs: ST L3G4200D（Doc ID 17116 Rev 3）；SUB 最高位自增（别名地址 + onPointer 标签 + incrementWhen）、DR 100–800 Hz、FS 8.75/17.5/70 mdps、DA/OR 状态位；OUT_TEMP（手册无零点）、部分轴、BDU/BLE/自测、FIFO、中断计 unmodeled。
mma845x.mjs: NXP MMA8451Q（Rev. 8.1，14 位）/ MMA8452Q（Rev. 8.1，12 位），family()；WHO_AM_I 0x1A/0x2A、左对齐补码与 FS 灵敏度、LNOISE ±4 g、OFF 2 mg/LSB、Ton1 = 2/ODR + 1 ms、STATUS DR/OW 置清、F_READ 与 06h→00h 自增（map next）、MSB 锁 LSB、STANDBY 写门控（注 4）与 ACTIVE 清零（注 2）、RST 引导与上电 Tbt 350 µs NACK、SRC_DRDY 与 INT1/INT2 脚；FIFO/横竖屏/自由落体/瞬态/单击/自动睡眠/自测/HPF_OUT 计 unmodeled。
veml7700.mjs: Vishay VEML7700（84286 Rev 1.8 + 应用笔记 84323）；地址固定 0x10，16 位寄存器低字节在前；ALS_CONF 增益/积分时间/关断（缺省 01h 关断）、上电 2.5 ms 后每个积分时间一个结果（PSM 另加等待）、码 = round(lux / (0.0042 × 800/IT × 2/gain)) 并 16 位饱和、ID C481h、关断保持数据；lux > 1000、阈值中断、WHITE 通道与保留 IT 码计 unmodeled。
opt300x.mjs: TI OPT3001/OPT3004（SBOS681C、SBOS929A）与 OPT3002（SBOS745A），同一 family() 两份数据；指数 + 12 位尾数（0.01 lx / 1.2 nW/cm² LSB）、自动量程取放得下的最小量程、积分时间 + 3 ms（自动量程起始另 +10 ms）、连续/单次（M 回 00）、CRF/OVF、FH/FL 与故障计数（锁存/透明）、ME 屏蔽指数、ID 5449h/3001h（OPT3002 没有器件 ID）；低量程 100 ms 转换降分辨率、转换结束模式与保留 RN 计 unmodeled。
max31856.mjs: Maxim MAX31856（19-7534 Rev 0）；只走 SPI（模式 1/3），0Xh 读 8Xh 写、自增 7Fh 回绕、无效地址 FFh；1SHOT（CS 变高开始、自清）与自动转换、tCONV 143/169、82/98 ms + 平均 + CJ 关 −25 ms + 表 4 开路测试时间；表 2/3 编码、表 1 范围钳位与 D6/D7、阈值比较器 2 °C 迟滞 / 中断锁存 + FAULTCLR、OVUV 暂停转换、开路 D0、DRDY 脚；断线读数、CJ 偏移/外部冷端补偿、电压模式计 unmodeled。
mcp9600.mjs: Microchip MCP9600（DS20005426G）；0x60..0x67，按寄存器顺序读、ID 0x40 + revision（缺省 0x10）、tPOR 20 ms、TC 250/63 ms 与 TH 320/80/20/5 ms、ΔT = TH − TC、TH Update/Burst Complete 写 0 清、式 5-4 IIR 滤波、关断与突发；原始 ADC、报警、18 位以下 EMF 量化、型号范围外的 Input Range 计 unmodeled。
mpl3115a2.mjs: NXP MPL3115A2（Rev 3.0）；气压 Q18.2 / 高度（5.3 节公式，BAR_IN、OFF_H）/ 温度 Q8.4，OST 单次按表 59 时间、ACTIVE 按 2^ST 秒、DR_STATUS 置位与读清、STANDBY 写门控、RST；RAW、FIFO、中断与差值/极值寄存器计 unmodeled。
bmp580.mjs: Bosch BMP580（BST-BMP580-DS004-02）；STANDBY/NORMAL/FORCED/CONTINUOUS、DEEP STANDBY 起动 4 ms、表 4 转换时间、ODR 表、IIR 递推与 shdw_sel、读突发影子、INT_STATUS 读清与 por、drdy、INT 脚锁存模式；FIFO、OOR、脉冲 INT、NVM 命令计 unmodeled；SPI 不建（模式 0/3 相位不同）。
lps25h.mjs: ST LPS25H（DocID023722 Rev 3）；子地址 MSB 自增（A 与 A|0x80 双映射 + onPointer）、PRESS_OUT = 4096 × hPa − REF_P、T = 42.5 + TEMP_OUT/480、ODR 1/7/12.5/25 Hz、STATUS DA/OR、SWRESET；单次转换时间、BDU、中断、FIFO、AUTO_ZERO、RPDS 计 unmodeled。
lps35hw.mjs: ST LPS35HW（DocID029129 Rev 1）；I2C 与四线 SPI（模式 0/3，bit7 R/W、bit6..0 地址，IF_ADD_INC 自增，SIM 3 线不驱动 SDO，衍生 lps35hw-spi）；子地址 MSB 无意义、PRESS_OUT = 4096 × hPa − 256 × RPDS、TEMP_OUT = 100 × °C、ODR 1..75 Hz、BDU 锁到读 PRESS_OUT_H、SWRESET 恢复 8.6 节所列寄存器；单次转换时间、STATUS 清除、LPF、中断、FIFO 计 unmodeled。
mt6816.mjs: MagnTek MT6816（Rev. 2.1）；只走四线 SPI（模式 3，头字节期间 SDO 驱动 0x00）；0x03/0x04 14 位角度 + No_Mag_Warning + 偶校验位 PC（读 0x03 锁存 0x04）、0x05 Over_Speed；支持 16 位单寄存器读与连续突发读；OTP 配置与表外地址计 unmodeled。
ad7793.mjs: Analog Devices AD7793（Rev. B）；只走 SPI（模式 3，8 位通信寄存器 WEN/RW/RS、定长切帧 framed 支持单次 CS 内背靠背访问、4 字节 0xFF 复位）；STATUS（0x88，RDY/ERR/SR3/CH）、MODE（0x000A，连续/单次/空闲/掉电/校准与表 16 更新率）、CONFIG（0x0710，通道/增益/参考/单双极性/内部温度/AVDD 监视）、24 位 DATA（读后置 RDY=1）、ID（0x4B，0xXB）、IO/OFFSET/FULLSCALE；CREAD 连续读与保留通道/更新率计 unmodeled。
sgp40.mjs: Sensirion SGP40（version 1.2）；执行时间按表 8 典型值、上电按表 3 典型 0.4 ms；手册外的 0x202F get_feature_set 按实物读数（0x3220/0x3240，Adafruit issue #19）与 Sensirion 驱动的 1 ms 建模；两字节命令 + 6 字节参数（补偿字）、测量/自检/读序列号期间整片 NACK（nack）、sraw 原始信号、自检 0xD4xx、关加热板。

描述文件的形状（纯数据，可 JSON 序列化；十六进制可写成 "0x.." 字符串）
{ type, title?, chips?: [数据手册覆盖的确切型号]（进设备目录 chips，HOST_CONTRACT §19；每份内置描述文件都写）, chipsBy?: {param: 'address', values: {'0x44': [型号]}}（订货型号定地址时：每个允许地址一个键，chips = 并集；sht4x、mcp4725）, datasheet: [{name, version, url?, sections: [...]}],
  address?: {default, allowed?, hint?}（没有 address 的芯片只走 SPI，必须声明 spi）, quantities: {名: {min, max, default, unit?, description?} | {type: 'boolean', default, description?}}, params?: {名: {min, max, default}},
  registers?: {名: {reset}}, labels?: {名: 字面量}, powerUpUs?, powerUp?: [效果], resetPin?: {pin, active, pull?, minActiveUs?, recoverUs?}, gatePin?: {pin, activeLevel: 0 | 1, pull?}, i2c?: {pec?: boolean}, readLenFrom?: 'header' | {header: true, mask?, shift?, offset?} | {register, mask?, shift?, offset?} | 表达式, fill?,
  measurements?: {名: {timeUs: 表达式, sample: 'end' | 'mean', capture?: {名: 表达式}, fields: {名: 表达式}}},
  frames?: {名: {fields: [{name?, value, bytes 1..4, order 'be' | 'le'}], crc?: {poly, init, xorOut?}, readLenFrom?, event?: {kind, at: 'begin' | 'complete', data: {键: 表达式}}}},
  programs?: {名: start 效果}, state?: {键: 表达式},
  nack?: {read?: 表达式, write?: 表达式}（为真时该方向的地址头 NACK，如测量进行中整片不应答）,
  protocol: 'command', command: {bytes: 1 | 2, prelude?: [效果], unknown?: [效果]}, read: {idle: 帧名 | null}, commands: [{code | mask + match, args?: 0..6, do: [效果]}]
  | protocol: 'register', pointer: {bytes: 1 | 2, increment: 'next' | 'register' | 'none', unmappedRead?: 'fill'（手册定义表外地址读出值时，读出 fill 且不计 unmodeled）},
    map: [{at, register, bytes?, order?, access 'r' | 'rw' | 'w', writable?, commit 'word' | 'byte', read?: 表达式, readLenFrom?, next?: 表达式（自增时它之后的地址，手册自增表不是加一时用）, onWrite?: [效果], onRead?: [效果], onPointer?: [效果]}],
    spi?: {mode: 0..3 | [模式…], addrBytes?: 1 | 2, addrOrder?: 'be' | 'le', header: {order?: 'be' | 'le', read: {mask, match}, burst: {mask, match} | 'always' | 'none', address: {mask, shift?}, valid?: {mask, match}}, miso?: 表达式, headerMiso?: 表达式, statusByte?: 表达式, framed?: 布尔, resetBytes?: {byte, count}, onRelease?: [效果]} }
  onSet?: [效果]（set 改了物理量之后执行，如过压这类随时检测的故障位）
spi：寄存器指针型芯片的四线 SPI 帧约定，有它才另有 <type>-spi 设备。片选有效期间第一个字节是头字节：(头 & read.mask) === read.match 为读，burst 同理（'always' = 总是突发，'none' = 仅单寄存器），
     valid 可选过滤有效头字节（如 AD7793 WEN = 0），framed = true 在当前寄存器定长字节传完后切回等新头字节（同一 CS 内背靠背帧），resetBytes 连续匹配指定字节序列时复位。
     寄存器地址 = (头 & address.mask) >> shift；各组位不得重叠。之后每个字节是一个数据字节，读写走与 I2C 相同的寄存器、可写位、递增与 onRead；没有突发时只传头字节所指的那一个寄存器。
     mode 是手册给的 SPI 模式，手册允许两个不同 CPOL 的模式时写成列表（同 CPHA 如 [1, 3]，或同采样沿如 [0, 3]/[1, 2]，位翻转按片选那一刻 SCK 的电平定 CPOL 与对应 CPHA）；头字节期间按 headerMiso 驱动（缺省不驱动），写数据期间不驱动 MISO；读数据只在接了 miso 且 miso 表达式为真（缺省为真）时驱动。
     onRelease：片选释放时执行（手册写“CS 变高时生效”的动作，如 MAX31865 的单次转换与故障检测周期）。位翻转 SPI 下读数据按模式的时钟相位逐位移出（下一个字节先预看，onRead 仍在字节交付时执行）。
     不编造、计 unmodeled 并发 unmodeled 事件的：MCU 的 SPI 模式与 mode 不符（整笔事务不受理）、没有突发位却继续时钟的字节（不写、不驱动）。
     带 spi 的描述文件不能用只有 I2C 含义的 nack、onPointer，指针必须是一字节，协议必须是 register（编译时报问题）。
args：命令码之后同一写事务里的参数字节数，收齐才执行，arg 引用 = 参数字节按大端拼成的数；没收齐（STOP 或重复起始）命令丢弃并计入 ignored。
unmodeled 与 ignored（HOST_CONTRACT §9.1）：命令表里没有的命令码——描述文件声明了 command.unknown（手册定义的反应）就执行它并计 ignored，没声明就不执行、计 unmodeled 并发 unmodeled {reason, command}；
     寄存器表里没有的地址，写不落、读回 fill，计 unmodeled 并发 unmodeled {reason, register}。state 投影没写 unmodeled 时引擎自动补上 c.unmodeled。
increment：next 按字节地址跨过整个寄存器（字节寻址芯片），register 每个寄存器占一个地址（字寻址芯片，如 HDC1080 00h→01h），none 不动。
onRead：读满该寄存器最后一个字节后执行（读清标志）；onPointer：写事务的指针字节选中该地址时执行（写指针触发测量）。
效果：{reg, set} · {label: {...}} · {start: 运行器, measure, repeat: 'once' | 'continuous' | 'periodic', periodUs?, stretch?, labels?, onStart?, done?, then?} · {program} · {stop}
     · {slot, frame} | {slot, clear: true} | {slot, from} · {busy: µs, bound?: 'max'} · {reset: true} · {refuse: true} · {if, then?, else?}

适合与不适合
- 适合：I2C 上“写命令或指针 → 等测量时间 → 读字节”的传感器，物理量经线性换算、补码、量化、饱和与 CRC 编码，时序由测量时长与周期描述（温湿度、光照、温度、气压等单通道或少通道器件），
  以及 ADC、电流监视器、加速度计这类“配置寄存器 + 数据寄存器 + 读清标志”的器件。
- 仍需手写：单总线位时序（DHT、DS18B20 的 1-Wire 搜索与时隙）、按引脚边沿工作的器件（HX711、TCS3200、编码器）、UART 帧协议（MH-Z19、PMS、GNSS）、
  显示控制器（显存几何、像素格式、扫描方向）、反解补偿公式需要迭代或浮点式的器件（BMP280/BME680 的补偿反解）、FIFO / 中断引擎较多的器件（MAX30102、MPU6050）、
  SPI 上的命令/应答型器件（MCP3008 这类没有寄存器地址的帧）与只读帧器件（MAX6675、MAX31855：没有 MOSI、片选即移出一帧，已手写在 input/）。
- 还表达不了、需要新引擎能力的：指针字节带命令位与按事务选递增方式（TCS34725）、按寄存器抑制自增与无效地址 NACK（AS5600）、
  读数据时 MOSI 字节是下一个地址（MFRC522）、写入按“控制字节 + 数据”成对（BMP280/BMP388 的 SPI 写）。
  （SMBus PEC CRC-8、变长读帧 readLenFrom、引脚门控应答 gatePin、SPI 首字节同步状态 statusByte、2 字节 SPI 头 addrBytes: 2 与内联 spi-sensor 已于 Phase 2B 接入引擎。）

架构决策
- 描述文件只放数据，引擎里没有芯片分支；每份描述文件必须写明依据的公开数据手册（名称、版本、章节），编译时检查。
- 表达式求值顺序与写法逐项对应：迁移 sht3x、bh1750 时与旧的手写实现在同一随机脚本下逐步比对（总线应答、读出字节、state、事件），真实库固件在 UNO 与 ESP32-S3 上串口输出逐字相同。
- 物理量 set 的取值与电路参数同一规格，越界按用法错误在调度前失败；超量程由编码流水线的钳位表达（数据手册的饱和值）。
- 公开设备目录的 setParams 派生自 quantities；observations 派生自状态表达式及其引用。只有实际使用内联描述的实例才能知道通用设备的可写量与可观测状态。
- 宿主可以在电路里直接内联描述文件（i2c-sensor 与 spi-sensor），坏描述文件在固件启动前以 SIM_CIRCUIT_INVALID 失败，问题逐条列出。
- SPI 与 I2C 共用一份描述文件：寄存器、物理量、测量与状态只写一次，总线差异只在 spi 段的位声明里；离线测试用同一寄存器脚本比对两条总线的读出与 state。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

寄存器引脚扩展（2026-11-13）：
- `pins: {name: {kind:'digital', drive?, pull?, onChange?} | {kind:'analog', volts} | {kind:'pwm', periodUs, on, off, originUs?, run?, idle?, high?, low?}}`。全部值为表达式，数字电平为 0/1/null（释放），PWM on/off 是周期比例 [0,1)，originUs 决定共享相位。`pin.name` 读取数字网络电平或实际模拟输出电压；未接线时使用本模型自己的驱动/拉电平。
- 内置设备 optionalPins/needs 从声明派生；固定接线的内联 `i2c-sensor` 明确拒绝 pin-driving 描述，不会无声丢失引脚。无 quantities 的设备不公开空 `set` 动作。
- `protocol:'stream', stream:{read, onWrite?, onRead?}` 逐字节读写，`v` 是本字节；`command.repeat:true` 允许同事务连续命令；`onStop` 在 I2C STOP 执行。寄存器 `writeWhen` 决定是否可写，指针 `incrementWhen` 与 `wrap` 表示自增控制和回绕。
- `{unmodeled:'原因'}` 效果增加 c.unmodeled 并发同名事件。`published:{kind, fields:{statePath:[type,description,unit?]}}` 声明发布输出，必须引用 state 的实际字段，状态与事件同源。
