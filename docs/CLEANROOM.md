# 净室记录（CLEANROOM）

> L2 附录 | 父级: ../AGENTS.md

iter-builder 以 Apache-2.0 发布（只有 0.2.0 按 GPL-3.0-only 发布），不包含从 GPL/LGPL 项目复制、翻译或逐结构移植的代码。与 arduino-cli、esptool 等工具保持**输出**一致是目标；复用它们的**代码**是禁止的（见 CONTRIBUTING.md）。本文件记录开源前的来源审计，以及被判定为可疑的单元如何净室重写。

## 流程

1. **审计组**（可以阅读 GPL 源码）逐函数比对，判定 CLEAN / SUSPECT / DERIVED；对 SUSPECT 和 DERIVED 单元写出纯自然语言的行为规格，不含代码、伪代码、GPL 标识符或实现步骤。
2. **协调者**在不查看函数体的前提下，按行号把可疑单元换成桩。
3. **实现组**（从未接触 GPL 源码、审计材料和旧实现）只依据行为规格、公开规范和当前工作区的其余代码重新实现，并逐条声明遵守了隔离规则。
4. 用单元测试、联网 E2E（与 arduino-cli 逐字节一致）验证；再由独立复审员对照 GPL 源码复核新代码。

## 审计范围与结论（2026-10-28）

比对对象：arduino-cli、arduino-builder、go-properties-orderedmap、go-paths-helper、aily-builder、Arduino IDE 1.x、avrdude、optiboot、ArduinoCore-avr bootloaders、serial-discovery、serial-monitor、velxio，以及作为宽松许可参照的 gohex、python intelhex、Renode、rp2040js。

| 单元 | 判定 | 处理 |
| --- | --- | --- |
| `src/native/`（esptool elf2image / merge-bin） | 旧版 DERIVED（esptool，GPL-2.0-or-later） | 已净室重写，见 `src/native/PROVENANCE.md` |
| `src/arduino/properties.mjs` · `splitQuoted` | 旧版 DERIVED（go-properties-orderedmap，GPL-2.0-or-later） | 已按行为规格和黑盒测试净室重写；复审 CLEAN |
| `src/build/discover.mjs` · `preprocCommand` | SUSPECT（结构对应 arduino-cli 的预处理命令构造） | 本次净室重写 |
| `src/device/discovery.mjs` · `waitForNewPort` | SUSPECT（低；思路和常数对应 IDE 1.x 的上传端口等待） | 本次净室重写 |
| 其余全部 `src/**` | CLEAN | 无需处理 |

`src/store/hosts.mjs` 的宿主正则与回退顺序和公开的 package_index JSON 规范逐字一致，属于规范数据，不属于衍生代码。

## 本次重写

### `preprocCommand`（库发现阶段的预处理命令）
- 依据：行为规格，以及 Arduino Platform Specification 中 “Recipe to run the preprocessor” 和 “Global properties” 两节。
- 实现组声明：没有查看任何 GPL 源码，没有运行任何 git 命令，没有读取审计材料或旧实现。
- 验证：`npm test` 45/45 通过（另有 3 项跳过）；`npm run test:e2e` 3/3 通过，UNO Blink 与 arduino-cli 逐字节一致；ESP32 WiFi 草图正确发现 WiFi 和 Networking 库，编译成功。

### `waitForNewPort`（1200 bps 复位后等待上传端口）
- 依据：行为规格，以及 Platform Specification（`upload.use_1200bps_touch`、`upload.wait_for_upload_port`）和 Pluggable Discovery Specification。
- 实现组声明：没有查看任何 GPL 源码，没有运行 git 历史命令，没有读取审计材料或旧实现。
- 验证：新增 `test/discovery.test.mjs`，离线覆盖新端口优先、原端口回归、超时、枚举错误外传等情形。

### 独立复审
另一位审计员把两个新函数与 GPL 源码逐行对照：`preprocCommand` 对照 arduino-cli 的 `preprocessor/gcc.go` 与 aily-builder，`waitForNewPort` 对照 IDE 1.x 的 `SerialUploader.waitForUploadPort` 与 arduino-cli 的上传端口检测。
- 两个函数都判定为 **CLEAN**。共同点只有规格要求的可观察行为：默认预处理参数、只替换第一处、剔除 `-MMD`、0.5 秒和 3 秒两个时间点。另有一个常见的 250 ms 轮询间隔。
- 新增的测试和注释中没有 GPL 表述。
- ESP32 构建对比：同一个 WiFi 草图分别用 iterb 和 arduino-cli 编译 `esp32:esp32:esp32`，平台都钉在 3.3.10。工具链路径和构建路径对齐后，`.ino.bin`、`.bootloader.bin`、`.merged.bin`、`.partitions.bin`、`.elf` 五个产物的 sha256 全部一致，库发现结果也相同。

**如实说明**：复审员指出，两个新函数和被替换的旧 iterb 实现非常接近，比如变量名 `local`、同样的 `has()` 判断和两次链式 `replace`，以及相同的 500/250/3000 毫秒常数。实现组声明他们只看到桩，没有看到旧实现，也没有运行 git 历史命令。规格对行为的约束已经精确到这些细节，所以收敛到相近写法是合理的。这一点削弱了"重写与旧实现无关"的证据，但不影响结论：新代码与 GPL 源码没有系统性对应。

## 外设世界（2026-11-01 新增）

`src/sim/world`、`src/sim/devices`、`src/sim/esp` 不移植任何既有代码：

- 设备模型依据公开数据手册与规范实现，文件头注明来源（SSD1306、SH1106、ST7789、ILI9341、MAX7219、TM1637、SSD1680、HD44780、WS2812B、DHT22、HC-SR04、VC0706、I2S、Bluetooth Core Specification、RFC 791/768/793/826/792/1035/5227）。
- 2026-11-03 新增 DS3231（Maxim 19-5170）、MAX30102（Maxim 19-7065）、TB6612FNG / L298 / DRV8833 真值表，只依据各自公开数据手册；合成 PPG 的 SpO2 关系用教科书近似 SpO2 ≈ 110 − 25·R。测试用 Adafruit RTClib（MIT）与 SparkFun MAX3010x（MIT）作为固件里的真实库，只编译运行，不读入模型代码。AVR EEPROM 直接用 avr8js（MIT）自带的 AVREEPROM，iterb 只提供容量、向量、编程时间数据与预置入口。
- `src/sim/esp/firmware/` 的固件替身只按 Arduino-ESP32 与 ESP-IDF 公开头文件中的函数形状提供 `__wrap_*` 实现，不包含其实现代码。IDF RMT 发送接管读过 FastLED（MIT）的调用方式与 ESP-IDF（Apache-2.0）的 `driver/rmt_tx.h`、`driver/rmt_encoder.h`；DHT 接管读过 Adafruit DHT sensor library（MIT）的公开方法，字节换算依据 AOSONG 数据手册。
- `src/sim/esp/link-audit.mjs` 的 ELF 解析依据 System V ABI gABI。
- iterxlab 专有桌面端有同类能力。本仓代码为独立新写，未读取其协议实现函数体，未复制任何第三方代码；iterxlab 作为共同版权方确认相关接口与架构约定按 Apache-2.0 授权用于本仓。

## 描述文件引擎（2026-11-05 新增）

`src/sim/devices/described/` 是新写的：引擎与表达式层不移植任何代码；描述文件只依据各自公开数据手册（Sensirion SHT3x-DIS Version 7、ROHM BH1750FVI Technical Note Rev.C、TI TMP102 SBOS397I；
第二批：Sensirion SHT4x Version 6.5、SHT21/SHT20 Version 5、SGP40 version 1.2，TE HTU21D(F) HPC199_3，TI HDC1080 SNAS672A、ADS111x SBAS444E、ADS101x SBAS473F、INA3221 SBOS576C，Analog Devices ADXL345 Rev. G），出处写在文件里并由编译检查强制。
第二批没有既有的手写模型可比，期望值全部按手册公式与例题（CRC 例题、SHT21 图 15/16、INA3221 的 −80 mV 例）在测试里独立算出；端到端用例只用手写 Wire，不引入第三方驱动库。
sht3x、bh1750 的描述文件按本仓库原有的手写模型（同样依据上述手册）逐条改写，再用随机脚本逐步比对确认行为一致。端到端用例用 Adafruit SHT31 Library（BSD）与 claws BH1750（MIT）作为固件里的真实库，只编译运行，不读入模型代码。
SPI 帧约定（2026-11-13 新增）：引擎的 SPI 段是新写的；adxl345 的 SPI 声明只依据 ADXL345 Rev. G 的 SPI 节与图 37–39。端到端用例用 SparkFun ADXL345 Arduino Library 1.0.0 作为固件里的真实库，读过它的 `readFromSPI`/`writeToSPI` 只为确认测试草图会产生哪些事务（单字节无 MB、6 字节带 MB、SPI_MODE3），不读入模型代码。

## 屏上文字接管（2026-11-05 新增）

`src/sim/esp/firmware/esp32_shim.cpp` 的文字段与 `src/sim/world/text.mjs` 是新写的。替身只按公开头文件的函数形状提供 `__wrap_*`：Adafruit GFX Library 与 Adafruit SSD1306（BSD）的类声明（读过 `Adafruit_GFX::write` 的实现以确认光标与自动换行的可观察行为），U8g2（BSD-2-Clause）的 `clib/u8g2.h` 与 `u8g2_font.c` 中绘制入口、字体参考点函数的形状；C++ 修饰名按 Itanium C++ ABI 写出并在真实固件的 ELF 上核对。不复制任何库代码。
TFT_eSPI（2026-11-05 补充；FreeBSD/MIT 混合许可）：只按 `TFT_eSPI.h` 的类声明派生同布局子类并覆写其公开虚函数（读过 `write`、`drawChar`、`drawString`、`drawGlyph` 的实现以确认坐标、基准与步进的可观察行为），子类里的字宽、行高只读库的公开字体结构（`GFXfont`、`gFont`、`gxAdvance`），不复制库代码。

## 硬件随机数的种子（2026-11-11 新增）

`src/sim/esp/random.mjs` 与 `src/sim/esp/firmware/esp32_shim.cpp` 的随机数段是新写的。生成器是 SplitMix64：依据 Sebastiano Vigna 公开的说明与参考实现 `splitmix64.c`（https://prng.di.unimi.it/splitmix64.c，作者声明放入公有领域 / CC0），
按“状态加常数、两轮异或右移乘法、一次异或右移”的公开描述自己写出（JS 与 C++ 各一份），三个 64 位常数是算法的一部分；测试里的期望值取公开的参考输出（种子 1234567 与 0）。
替身只按 ESP-IDF 公开头文件 `esp_random.h`（Apache-2.0）的函数形状提供 `__wrap_esp_random` / `__wrap_esp_fill_random`，没有读取或复制 `hw_random.c` 的实现。
`hal_random` 是 Espressif 以二进制形式分发的 Wi-Fi 库 `libpp.a` 里的符号，没有公开头文件：它的名字、无参数并返回 32 位值的形状、以及“读随机数寄存器”这一行为来自对该库的符号表与反汇编的观察
（共 3 条指令），替身提供的是自己的同形函数，不含该库的代码。

## AVR 定时器比较匹配修正（2026-11-03 新增）

`src/sim/engines/avr/timer.mjs` 是 avr8js（MIT）`AVRTimer` 的子类，只重写 `timerUpdated`（比较匹配判定）并包一层 TCNT 写钩子。行为依据 ATmega328P 公开数据手册（Timer/Counter0、1、2 的 Output Compare Unit、Timing Diagrams 与快速 PWM 极值说明）；读过 avr8js 0.21.1 的 `timer.ts` 以确定要改的函数和内部字段，没有复制其代码，也没有参考任何 GPL 模拟器（simavr 等）。

## Renode 引擎与 CMake 构建（2026-11-01 新增）

`src/sim/engines/renode/` 与 `src/build/cmake/` 是新写的。依据：ST 公开手册 RM0090、RM0383、RM0008 与数据手册（寄存器、复用引脚、中断）；Renode 1.17（MIT）的公开源码，只用来确认模型行为和要接的接口；CMake、Ninja 只作为外部工具下载运行。桥里的 F1 RCC、F1 ADC 按 RM0008 实现；`IterbStm32I2c` 改编自 Renode 1.17.0 的 `STM32F1_I2C`（MIT，Copyright (c) 2010-2026 Antmicro），已在 `IterbBridge.cs` 与 `THIRD_PARTY_NOTICES.md` 保留完整版权与 MIT 许可声明。编写时没有读取专有桌面端仿真相关的函数体，也没有复制专有代码。

## Renode 平台描述（2026-11-03 补记）

`src/sim/engines/renode.mjs` 的 SAM3X8E 与 Wio SAMD51 平台描述由本项目作者原创编写（此前曾用于作者本人的实验性原型仓库），作者与版权方 iterxlab 确认按 Apache-2.0 授权用于本仓。

内容只有两类：芯片内存映射，以及 Renode（MIT）的公开模型类名。SAM3X8E 的 Flash、UART、EEFC0 地址与中断号，SAMD51 的 OSC32KCTRL、SERCOM2、SERCOM4 地址，已与 Atmel CMSIS 头文件 `sam3x8e.h`、`samd51p19a.h` 核对一致。

## 文件系统镜像（2026-11-03 新增）

`src/build/data.mjs` 是新写的，不移植任何代码。镜像由平台自带的 mklittlefs / mkspiffs（外部工具，按需下载运行）生成；ESP-IDF 二进制分区表格式依据 ESP-IDF（Apache-2.0）公开文档与 `esp_flash_partitions.h`；ESP8266 的 FS 区来自平台 boards.txt 数据；参数与 Arduino IDE 的 LittleFS / SPIFFS 上传插件对齐只依据其公开的命令行行为。iterxlab 专有桌面端有同类能力，编写时只对齐需求与验收点（错误分类、分区不许猜、快照安全），没有复制任何专有代码。

## 寄存器驱动引脚（2026-11-13）

`described/pins.mjs` 与四份 PCF8574/MCP23017/PCA9685/MCP4725 描述文件为本项目新写。依据分别为 TI PCF8574 SCPS068K、Microchip MCP23017 DS20001952C、NXP PCA9685 Rev.4、Microchip MCP4725 DS20002039E 的公开数据手册（描述文件逐项标章节）。真实固件仅调用已安装 Adafruit 库的公开 API；为确认 API 名称读了这些 BSD 库的头文件，没有复制库实现到模型。

## Windows 非 ASCII 执行路径（2026-11-17 补记）

`src/core/ascii-home.mjs` 的 PowerShell ACL 脚本、`GetShortPathNameW` 调用与共享 alias 命名规则（`ix-fw-<摘要>`、TEMP/PUBLIC 候选根）由本项目作者移植自 iterxlab 专有桌面端既有实现（约 72 行，集中在 ACL 与短路径脚本）。iterxlab 作为版权方授权该部分按 Apache-2.0 用于本仓；alias 同名同址是为了让桌面端宿主已有的 alias 与编译缓存继续命中。本文件不含第三方代码，所调用的 Windows API 与 .NET 类型均为公开接口。

## 输入与串口外设（2026-12-25 新增）

以下模型是新写的，只依据列出的公开手册、协议文档与供应商公开商品资料；没有打开过任何宿主对本包的补丁，也没有参考 Arduino 库或其他模拟器的实现。手册没写的行为不实现，代码与合同里标“未核实”或计 `unmodeled`。

- `input/rcwl9610.mjs`：无锡日晨物联《RCWL-9610》资料 V3.0（p.4、p.6、p.7）。HC-SR04+ 模块用这颗芯片是按供电范围与四种模式推得，没有原理图可核。
- `input/quadrature-encoder.mjs`：Avago《AEDR-8300 Series Encoders》AV02-0088EN（p.2–p.5）。
- `input/ir-tracker.mjs`：元件库“八路模拟循迹模块（IR红外功能关闭输入）”条目（引脚表，以及 IR 脚说明里转引的“其中，IR引脚为关闭红外功能，低电平有效。”），2026-12-25 经 `iterx parts get` 读到。**二手资料，未核实**：没有见到原始页面，条目没有给原件链接，它登记的商品页 http://item.taobao.com/item.htm?id=1001509304438 没能打开；没有原理图与数据手册。
- `input/tf-luna.mjs`：Benewake《TF-Luna Product Manual》SJ-PM-TF-Luna A05，2020-07-23（p.13、p.15、p.16、p.24、pp.34–35）。
- `input/pmw3901.mjs`：PixArt《PMW3901MB Product Datasheet》V1.00（2017-03-20，Table 9、Table 10）与 V1.40（2019-01-28，p.2、p.4、p.5）；公开版删去的串口格式与寄存器说明取自同门《PAW3335DB-TZDU Product Datasheet》V1.11（pp.23、25、26、33、40）。
- `input/cst816.mjs`：海栎创《CST816S register declaration》（5 页，无版本号）、《CST816D Data Sheet》V1.3（pp.4–7）、《CST816S Datasheet》V1.4。芯片编号值 0xB6 没有手册依据，标“未核实”。
- `uart/ydlidar-gs2.mjs`：EAI《YDLIDAR GS2 开发手册》V1.6.1（2022-06-17，印刷页 3–10、15、16）与《YDLIDAR GS2 Data Sheet》V1.6（p.4、p.6）。
- `uart/serial-servo-board.mjs`：RTrobot《Servo Motor Controller Instructions for use》Ver 3.15（p.2、p.4、p.22）。
- `uart/bus-servo*.mjs`：飞特《Serial Bus Smart Control servo Communication Protocol Manual》V1.01（2019-02-19，pp.2–7）、Waveshare《Communication Protocol User Manual》（pp.10–11，SYNC READ）与文档站 ST / SC 舵机寄存器表、飞特各型号产品规格书、ROBOTIS e-Manual 的 Protocol 1.0 / 2.0 与七个型号页（网页没有页码，2026-12-25 读取）。逐项出处见 `bus-servo-tables.mjs` 文件头。没有看任何厂商或第三方的舵机库源码。

## 电机与输出器件（2026-12-25）

以下内容只依据各自的公开手册、规范和商品页新写，没有读取或复制任何驱动库、模拟器或其他补丁的实现；测试的期望值抄自手册，页码写在测试里。

- `h-bridge`：杭州中科微 AT8236-S409-V1.1；富满 TC1508A（S&CIC2159 Version 1.0）与 TC1508S（S&CIC1061）；MX1919 Rev1.0；东莞海歌 HG7881C Ver 1.0；ST L6201/L6202/L6203；屹晶微 EG2104 V1.1。分立 MOS 板没有手册，依据商品页真值表（sharingwin.com 10 A 双路板、qqtrading.com.my XY-160D，后者与 DFRobot DRI0041 手册同表）。
- `servo` 的连续旋转：Feetech FS90R 产品规格书 V2.0。
- `dc-motor` 的编码器输出：Pololu 25D Metal Gearmotors 数据手册 Rev 2.0（July 2026）；上拉式输出依据 Pololu 3081 商品页。
- `switch-actuator` 的泵、电磁铁、阀、雾化片只是开关负载的名字，没有抄自任何实现；雾化片频率取自 Seeed Grove - Water Atomization v1.0 产品页。
- `pwm-fan`：Intel《4-Wire Pulse Width Modulation (PWM) Controlled Fans Specification》Rev 1.3（September 2005）。
- `linear-actuator`：Actuonix《Miniature Linear Motion Series · P16》数据手册（Copyright 2016）。
- `pwm-esc`：《BLHeli_S manual SiLabs》Rev 16.x。解锁保持时间、零油门死区、信号丢失的处置和方向脚没有公开依据，标为未核实。
- `bldc-hall-driver`：上海居逸《JY01》V3.5（JY01_V3.5_20171020）与《JYQD-V7.3E2》驱动板说明；TI DRV11873 数据手册 SLWS237A（November 2014）。JY01A 没有找到资料，未收。
- `bldc-3pwm`：瑞盟《MS8313》v1.0（2017.09.19）、TI DRV8313 SLVSBA5D、IR2104 PD60046-O、TI DRV8302 SLES267C、TI DRV8301 SLOS719F。

## git 历史

公开仓库历史从完成全部净室重写、许可证合规补全与内部记录清理后的干净起点开始，不包含早期未重写实现或历史测试工具链配置。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
