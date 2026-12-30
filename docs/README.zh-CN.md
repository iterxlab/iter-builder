# iter-builder（中文）

[English](../README.md) | 简体中文

**一个极小、开放、跨平台的工具，编译 / 烧录 / 仿真 Arduino 生态里的任意板卡。**

`iterb` 是零原生依赖的 Node.js 嵌入式工具链（仅含两个可选的 MIT 纯 JS 仿真依赖：`avr8js` 与 `rp2040js`；需要 Node.js ≥ 20.19.0，推荐 22 LTS）。它直接读取各板卡厂商早已公开发布的
`package_index.json` / `platform.txt` / `boards.txt`，所以**厂商支持的板子开箱即用**：AVR、ESP32 全系、
ESP8266、RP2040/RP2350、STM32、nRF52、SAMD/SAM、Renesas RA、Teensy、CH32V、GD32 等，
**Linux / macOS / Windows** 三平台一致。

```bash
npm i -g github:iterxlab/iter-builder#main        # 稳定版 / 生产分支
# npm i -g github:iterxlab/iter-builder#dev       # 开发分支
iterb build  MySketch -b arduino:avr:uno          # 只装这块板需要的工具，然后编译
iterb sim    MySketch -b arduino:avr:uno          # AVR 仿真运行固件
iterb upload MySketch -b esp32:esp32:esp32 -p COM5
iterb monitor -p COM5 --baud 115200 --until "ready" --timeout 10s
iterb dev    MySketch -b uno --sim                # 保存即编译 + 仿真（或 -p 端口：烧录 + 串口）
```

## 设计要点

- **Windows 解包**。系统 `tar` 缺少内置 bzip2 时，iterb 自行解压 `.tar.bz2` 和 `.tbz2`。安装 STM32 无需另装 `bzip2.exe`。解包时检查路径和数据完整性。校验失败时保留原安装。
- **没有芯片专用代码**：所有芯片差异来自平台自带配方，按 Arduino 平台规范执行；加板卡 = 加一个索引 URL（`ITERB_INDEXES`）。
- **与 arduino-cli 逐字节一致**：AVR、ESP32（含 S3/C3/C6）、ESP8266、SAMD、SAM、Renesas RA、STM32 的固件与链接映射全部核对一致；
  UNO Blink 在三平台都是 `fca1d74f…84c3`，本机 `npm run test:e2e` 可随时复证。
- **常用板短名**：`-b uno`、`-b esp32-s3`、`-b pico`… 约 50 块（`iterb boards --common`）。
- **按需、轻量**：压缩包约 1.3 MB（解压约 3.5 MB），无原生模块；ESP32 编译只下载平台 18 个工具里真正被配方引用的 3 个；归档校验展开后自动删除；已有 Arduino15 只读复用。
- **快**：并行编译、跨项目全局 core 缓存与逐编译单元的全局目标文件缓存（同一个库、同样编译条件只编一次，设备版与仿真版、不同项目共用；按 .d 依赖内容核对，嵌入了构建路径的目标只在原目录复用）、推测并行依赖发现（与串行等价）、命令指纹 + .d 依赖的增量编译；
  链接戳让无改动重编直接跳过链接（UNO 10 ms、ESP32 0.13 s）；esptool 的 elf2image / merge-bin 进程内实现（8 款 ESP 芯片与官方逐字节一致），ESP32 改一行 7.9 s → 1.9 s。
- **开发循环**：`iterb dev` 监视草图，每次保存自动增量编译 → 烧录 + 串口 / 仿真，一轮约 0.4 s（UNO 仿真）。
- **仿真内建**：AVR（avr8js）；ESP32-C3/C5/C6/H2/P4/S3（Espressif 官方 esp-emu 1.3.0，串口 + GPIO 时间线）；经典 ESP32（官方 QEMU）；RP2040（rp2040js + 官方 bootrom）；STM32F1、STM32F4、SAMD21、UNO R4 WiFi、Due、Wio Terminal（Renode）。全部按需自动安装、按 sha256 校验；`npm run verify:sim` 本机全量验证。
  `--expect` 断言串口输出（CI 直接可用）、`--until` 命中即停、`--gdb <端口>` 在 QEMU / Renode / rp2040js 上开 GDB 远程调试并给出同架构 gdb 命令。
- **外设世界（只出数据，191 种设备类型）**：`iterb sim --circuit f.json` 用数据把外设接到真实固件上：按键、电源开关、模拟输入、LED、舵机、WS2812、SSD1306/SSD1315/SSD1309/SH1106、ST7789（含 ST7789V3）/ILI9341、MAX7219、TM1637/TM1650 数码管、SSD1680、HD44780、扬声器、I2S 功放与麦克风、WM8960 音频编解码器、功放与语音播放模块（DFPlayer/YX5300/JQ-DY/SYN6288）、VC0706 摄像头、DHT、HC-SR04、HX711 称重 ADC、ST7735/ST7735S、GC9A01、ILI9488 彩屏、74HC595 移位寄存器、动态总线门控（`bus-gate`）、SHT3x/SHT4x/SHT2x/SHTC3/HTU21D/HTU31D/HDC1080 温湿度、TMP102/LM75/TMP75/TMP275/MCP9808 温度、ADS1115/ADS1015 ADC、INA219/INA226/INA231/INA3221 电流功率与 MAX17043/MAX17044 电量计、ADXL345/BMA400/LIS3DH/SC7A20/MPU-6050/6500/9250/ICM20689/LSM6DS3/LSM6DSO/MMA8451/MMA8452 惯性传感器、HMC5883L/QMC5883L/QMC5883P/AK09911 磁力计、AMG8833 红外热成像、BMP180/BMP280/BME280/BMP388/BMP580/LPS25H/LPS35HW/MS5611/MS5803/MS5837/MPL3115A2 气压计、BME680/BME688 气体气压温湿度、BH1750/TSL2561/TSL2591/VEML7700/OPT3001/OPT3002/TCS3200/TCS34725 光感与颜色、DS18B20 1-Wire 温度、HX710A/B 压力 ADC、VL53L0X/VL53L1X/VL6180X ToF 测距、SCD30/SCD40/SCD41/SGP30/SGP40/ENS160/MH-Z19/Winsen 气体（ZE08/ZE07/ZE25）与 PMS5003/PMS7003 颗粒物、HLK-LD2410/LD2450 毫米波雷达、AS5600/MT6701 磁编码器、AD9833 波形发生器、PAJ7620U2 手势、EC11 旋转编码器、DS1307/DS3231 实时时钟、MAX30102/MAX30105 脉搏血氧、MAX6675/MAX31855/MAX31856/MAX31865/MCP9600 热电偶与铂电阻、PCF8574/MCP23017/XL9535/XL9555/PCA9685/MCP4725 扩展与 DAC、GNSS 定位（NMEA）、薄膜矩阵键盘、低边开关（`low-side-switch`）、ULN2003 步进（`uln2003-stepper`）、H 桥（TB6612FNG/L298N/L298P/DRV8833/DRV8837/A4950/IBT-2/L293D/TA6586/L9110S）、步进驱动（A4988/DRV8825/TMC2208）、数字输出模块（LM393/LM339/A3144/74HC14/TTP223/PIR/NE555）、CAN 控制器（`mcp2515`）、AT 模组与串口屏（`esp-at`/`at-modem`/`serial-hmi`/`rs485`/`rs232`/`uart-bridge`/`uart-event`/`fingerprint`）、内联描述文件 I2C 传感器（`i2c-sensor`）、总线监视器（`i2c-monitor`/`spi-monitor`，level interface，见 HOST_CONTRACT §15）、Wi-Fi 虚拟局域网（`wifi-ap`：缺省带 NTP/HTTP/MQTT/TLS 观测）与 SoftAP 虚拟手机（`wifi-client`）、BLE 虚拟主机与外设（`ble-central`/`ble-peripheral`）。结果是最终状态、`--events` 数据流和 `expect` 断言，画面归上层；ESP32 族上经 Adafruit GFX、U8g2、TFT_eSPI 画的字带坐标、字号、颜色与所在的屏报出；引擎接不了的设备直接报 `SIM_DEVICE_UNSUPPORTED`（`--unsupported report` 改为写入 `unsupported[]`）。AVR 板的 EEPROM 断电保持；ESP32 族接电路时已提交的 Flash 写入在同一次运行里跨断电保留。`iterb sim-devices` 列出全部 191 种类型，能力矩阵见 [README.md](../README.md)。
- **STM32 真固件仿真**：Blue Pill、Black Pill、Nucleo 跑在 Renode 芯片模型上，固件一行不改、不链接替身，Arduino、HAL、FreeRTOS、裸机都一样；时钟从固件读出，按键、PWM、ADC、舵机、WS2812、I2C/SPI/串口外设、DHT、HC-SR04、断电重启都已实测。USB 没有模型，USB CDC 串口用不了；没有 I2S、Wi-Fi、BLE 模型。
- **CMake 工程（CubeMX）**：有 `CMakeLists.txt` 且没有 `.ino` 的目录不需要 `-b`：`iterb build ./firmware`、`iterb sim ./firmware --circuit c.json`，CMake、Ninja、arm-none-eabi-gcc 都由 iterb 管理，芯片从 `.ioc` 读取或用 `--chip` 指定。`upload`、`dev` 仍只支持 Arduino sketch。
- **链接审计（ESP 接电路时）**：启动前读固件 ELF 符号。跑不下去的固件（经典 ESP32 的 Wi-Fi、C5/C6/H2 的 BLE）报 `SIM_FIRMWARE_UNSUPPORTED`，不再卡死；绕开替身的驱动（C6 上的 FastLED、TFT_eSPI、`spi_device_*` 等）在电路里有设备会因此收不到数据时报 `SIM_DEVICE_UNSUPPORTED`，否则写进结果的 `warnings` 字段和日志。表外直接写寄存器的库依然查不出来。ESP32 族结果带 `radio`：固件链进了哪些射频（Wi-Fi、软 AP、ESP-NOW、BLE、SNTP、TLS），接电路时还有固件交给驱动的 Wi-Fi 凭据（是否来自存储：`wifi-ap` 缺省 provisioned，凭据预置进 NVS 分区，`WiFi.begin()` / WiFiManager 不改就能连）与驱动自己给出的关联 / 断开原因（docs/HOST_CONTRACT.md §16）。经典 ESP32、S3 上真实 FastLED 能驱动灯带；ESP32 族的 DHT 只支持 Adafruit 库、HC-SR04 只支持 `pulseIn()`，手写时序启动前拒绝；VC0706 等串口设备接 `Serial1`/`Serial2`。
- **国内加速**：在中国大陆自动启用 Espressif 官方国内镜像（`ITERB_MIRROR=auto|cn|off`），也可用 `ITERB_MIRRORS` 指向团队自己的 sha256 镜像（`iterb mirror export` 生成，含索引快照与 manifest.json，索引先取快照再回上游）；字节仍按校验和验证，失败回退官方源。
- **数据分区（data/）**：`--data <目录> [--filesystem littlefs|spiffs]`（Node API 为 `data: true | {dir, filesystem}`）把目录做成 LittleFS / SPIFFS 镜像：`build` 多出 `data.<fs>.bin` 与结果的 `data` 段，`upload` 在固件之后把它写到数据分区偏移（`--data-only` 只写镜像），esp-emu / QEMU 仿真时放进模拟 Flash，固件 `LittleFS.begin()` 直接读到。分区来自本次编译的分区表（ESP32 族）或 boards.txt 的 `build.spiffs_*`（ESP8266），镜像由平台自带的 mklittlefs / mkspiffs 生成；FAT 不支持。错误码与字段见 [HOST_CONTRACT.md §11](HOST_CONTRACT.md)。
- **无硬件验证烧录**：`iterb upload --virtual` 用真实 avrdude 烧进本机虚拟 STK500 芯片（UNO/Nano/Mega），逐字节比对并运行读回的 Flash。
- **真板调试**：`iterb debug -b <板> --info` 按平台自带的 `debug.*` 数据解析 elf、同架构 gdb、OpenOCD 与 SVD（与 `arduino-cli debug -I` 一致）；不带 `--info` 时编译后启动 OpenOCD 作 GDB 服务器并给出 gdb 命令（ESP32-S3/C3/C6/H2/P4 走芯片内置 USB-JTAG）。
- **为自动化而生**：所有命令 `--json` 输出单一信封（stderr 为 NDJSON 进度事件）、稳定错误码、`fix` 修复建议与退出码；`iterb runtime-info --json` / `runtimeInfo()` 无需上下文即可返回包版本、API 主版本与运行树 SHA-256 摘要；Node API 支持 `createContext({ onEvent })`。
- **开放**：Apache-2.0（[LICENSE](../LICENSE)、[NOTICE](../NOTICE)），只有 0.2.0 按 GPL-3.0-only 发布；随包改编的 Antmicro Renode `STM32F1_I2C`（MIT）与运行时从上游下载的工具链/核心/仿真器均保留各自许可证，见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)；贡献须 DCO 签名（[CONTRIBUTING.md](../CONTRIBUTING.md)），安全问题见 [SECURITY.md](../SECURITY.md)。

## Node API

库按 `ITERB_HOME/libraries/<名称>/<版本>/` 并存，安装新版本不会覆盖其他项目的版本。构建默认使用同平台 `iterb.lock.json` 中的库版本；Node API 的 `lockedLibraries: ['Name@1.2.3']`（也接受 `{name, version}`）可覆盖其库选择，平台与工具核对仍保留。锁应包含依赖闭包；空数组隐藏全部全局库，不传且无锁时取各库已装最高版本。项目本地库和平台库仍可见，但同名库必须符合锁定版本。缺的确切版本按需安装，旧平铺安装首次使用时离线迁移。查库结果跨项目和设备/仿真构建共享，宏、库版本或本地头文件变化时重新解析。

库不碰宿主进程（不接 Ctrl+C、不写 stdout、不读 stdin），一切经参数与回调交给调用方：

```js
import { createContext, simulate, simCapabilities, runtimeInfo, monitor } from '@iterx/builder';
const info = await runtimeInfo();                       // 无需上下文/联网：{schema, apiVersion, package, implementation, features}
const ctx = await createContext({
  onEvent: (e) => {},                                   // 结构化进度事件
  fetch: net.fetch,                                     // 全部下载与索引请求（桌面端传 Electron net.fetch，走系统代理）
  node: { execPath: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }, // esptool 替身脚本的运行时
});
const ac = new AbortController();                       // ac.abort('user-stop') 结束运行，字符串写进 stoppedBy
const r = await simulate(ctx, {
  sketch: './Blink', fqbn: 'arduino:avr:uno', duration: '2s', platformVersion: '1.8.8', signal: ac.signal,
  libraries: ['./my-libs'], properties: ['k=v'],        // 透传给内部 build，同 build()
  onSerial: (chunk) => {},                              // 串口实时输出
  onDeviceEvent: (e) => {},                             // {us, device, kind, data}：frame / light / pin / serial / audio / power …
  circuit,                                              // expect 支持时间窗 {from, to, mode: always|ever|never, every?}，目标是设备或 MCU 引脚 {pin}；
                                                        // observe: ['D13'] | 'all' 发 pin 事件；probes 只记值不判定（r.probes[].values）
  unsupported: 'report',                                // 接不了的设备进 r.unsupported[]，相关断言 ok:null
});
await simCapabilities(ctx, { fqbn: 'arduino:avr:uno' }); // 不编译不运行：{engine, clock, circuit, capabilities, deviceTypes, eeprom}
// r.clock：{controlled}（QEMU 墙钟为 false 并给 reason）；r.firmware：本次实际运行的 elf / 镜像 sha256；
// r.devices[id].level / via、r.checks[].level：查得有多真（device / library / interface / unverifiable）
await monitor(ctx, { port: 'COM5', signal: ac.signal, onData: (chunk) => {}, input: someReadable });
```

取消 `build` / `upload` / `prepare` / `simulate` 同样停下按需安装：下载中止、`.part` 删除、锁释放（`ABORTED`）；网络失败的下载保留 `.part`，下次调用接着续；持有进程已不存在的安装锁立即回收，活进程持有的锁一直等（每分钟提示在等谁），取消才停。

完整宿主合同（时间窗断言、引脚目标、探针、level/via、unsupported 原因码、事件形状）见 [HOST_CONTRACT.md](HOST_CONTRACT.md)。CLI 对应 `iterb sim --unsupported report`。

ESP32-C3/S3 等 esp-emu 芯片接电路仿真时，深度睡眠（`esp_deep_sleep_start`）由替身接管：睡着时 CPU 不执行，虚拟时钟按事件（刺激、设备定时器、断言与探针的采样点、唤醒）直接推进，不再按 3 ms 时间片空转，“每 30 分钟测一次、测完深睡”的固件 2 小时虚拟时间几秒跑完；唤醒等价于复位，`RTC_DATA_ATTR` 保留，`esp_sleep_get_wakeup_cause()` / `esp_reset_reason()` 与真机一致，按 IDF 规则保持的脚（`gpio_hold_en`）电平不变、其余高阻；C3 上配定时和/或 GPIO 唤醒的睡眠由 esp-emu 1.3.0 原生完成（ROM 打印 `rst:0x5 (DSLEEP)`，RTC 内存与唤醒事实来自模拟的硬件，`deepSleeps[].native`），其余唤醒源与芯片由替身接管；定时、C3 的深睡 GPIO、S3 的 ext0/ext1 唤醒按事实判定，ULP 唤醒无法建模时运行停在入睡时刻。结果的 `sleep` 与 `deep-sleep` / `sleep-skip` 事件如实标出被快进的时段，`boot.restarts` 列出每次不是上电的启动及原因（panic 带原因文字、`sw`、看门狗、`deep-sleep`）与是否意外（合同 §18）。浅睡眠（`esp_light_sleep_start`）：C3 只配定时唤醒时由 esp-emu 1.3.0 自己睡、自己叫醒，返回 `ESP_OK`、RAM / 引脚 / `esp_timer` 连续，记进 `sleep.lightSleeps` 并算作睡眠时间，长睡快进；模拟器做不对的情况（S3/C5/C6/H2/P4 不从浅睡返回，C3 浅睡另配了 GPIO/UART/Wi-Fi/BT 唤醒，主机的 PWM/RMT 波形还在跑）运行停在入睡时刻，`stoppedBy: 'light-sleep-unsupported'` 带结构化的 `unsupported.gap`（合同 §18.5）。经典 ESP32（QEMU 墙钟）不快进。

ESP32 族接电路仿真时，固件的硬件随机数（`esp_random()`、未设种子的 `random()`）由运行种子决定：`simulate` 的 `seed` / `iterb sim --seed <n>`，不给时用固定默认值，所以同一固件、电路与刺激的两次运行默认就相同（合同 §17）。

真实库覆盖以 [README.md](../README.md) 的逐平台表及对应固件夹具为准，不由设备族名推断全部型号。芯片型号到设备类型按各设备描述的 `chips` 列表映射（逐条对照过规格书，HOST_CONTRACT §19），不按名字相似推断：SSD1315、SSD1309 与 SSD1306 的命令表不同（参数个数、IREF/淡出/放大/内容滚动，SSD1309 没有电荷泵、有命令锁），各自是独立类型，表外操作码和画面不渲染的效果计 `unmodeled`；ST7789V3 在已建模的命令上与 ST7789V 相同，声明在 `st7789` 上；BME688 独立建模（`bme688` / `bme688-spi`），与 BME680 分开。TCS34725 的 TYPE 00 读在数据块 0x14..0x1B 内前进，此处与 TAOS135 表 4 字面不一致（表 4 写每次访问同一寄存器），依据为主流库在真机上的使用情况，尚未用实物核实：Adafruit TCS34725 1.4.4 `Adafruit_TCS34725.cpp` 的 `read16()`（第 72–77 行，`getRawData()` 第 207–210 行调用）、hideakitai TCS34725 0.1.2 `TCS34725.h` 的 `update()`（第 224–232 行，从 0x14 连读 8 字节）、DFRobot_TCS34725 1.0.0 `DFRobot_TCS34725.cpp` 的 `readReg()`/`readRegword()`（第 193–215 行，第 73–76 行调用）；其它寄存器、写入与越过 0x1B 的读保持表 4（后者计 unmodeled）；BMP388 的 0x30 读出 Bosch 派生驱动核对的校准 CRC，取值依据驱动而非规格书；ENS160 的 STANDARD 数据周期（缺省 1 s）是模型参数，规格书没有给出；PAJ7620U2 不建模手势识别，`gesture` 动作置芯片该置的中断标志。新增模型的真实库固件：U8g2 2.36.19、Adafruit SSD1306 2.5.17、Adafruit ST7735 and ST7789 1.12.0、Adafruit TCS34725 1.4.4、RobTillaart AS5600 0.6.7、Adafruit BMP3XX 2.1.6、ENS160 - Adafruit Fork 3.0.1、RevEng PAJ7620 1.5.0，UNO 与 ESP32-C3 各跑一遍（`test/sim/chip-models.firmware.test.mjs`）。E3 的新增夹具固定库版本，覆盖 UNO/C3；SCD40/41 在 UNO 与 C3 上均使用 Sensirion I2C SCD4x 1.1.0（同时核对规格书原始码），ILI9488 使用原 Arduino_GFX 显示驱动与公开 DataBus HAL 传输适配器，不宣称失败过的默认库路径兼容；MAX6675 用 Adafruit「MAX6675 library」1.1.2（位翻转读 16 位，UNO/C3 各一例：注入温度、开路位 D2、掉电）；MAX31855 用 Adafruit MAX31855 library 1.4.2（硬件 SPI 模式 0，UNO 另加库的软件 SPI；C3 上 BusIO 的软件 SPI 直接读写 GPIO 寄存器、绕过 GPIO HAL，替身看不到，不宣称支持）；MAX31865 用 Adafruit MAX31865 library 1.6.2（硬件 SPI 模式 1，UNO 另加软件 SPI 模式 1；单次转换、开路/短路/过压故障与自动故障检测周期，软件 SPI 同样只验 UNO）；MPU9250 只验加速度、陀螺仪和温度，不包含独立 AK8963 磁力计。`test/sim/e3-boundaries.test.mjs` 为 TSL2591、VL6180X、SCD30、MH-Z19、PMS 补充输入越界、地址与断电边界，属于离线模型证据，与历史真实库正常读数证据分开。

命令、环境变量与 API 详见 [README.md](../README.md)。
