# test/

sim/e3-boundaries.test.mjs: TSL2591/VL6180X/SCD30 的输入越界、错误地址、断电 NACK 与恢复；MH-Z19/PMS5003/PMS7003 输入越界、断电 UART 静默与恢复。仅离线模型边界，不冒充真实库负向用例。

sim/audit.test.mjs 与 e3-closeout.firmware.test.mjs: 默认 Arduino_HWSPI 的真实 C3 ELF 在启动前拒绝，公开 HAL transport 放行；离线核对 exact 方法符号（HWSPI、ESP32SPI、SWSPI）、非 ESP 放行、无 SPI 仅 warning。

sim/e3-closeout.firmware.test.mjs: E3 剩余设备的固定版本真实库夹具，UNO 单 worker 运行（C3 只跑 UNO 编不过的 ICM20689 与默认 HWSPI 拒绝；ESP32-C3 的器件库抽样只留替身调用形态的代表（见 sim/CLAUDE.md 的“C3 替身调用形态代表”））；BMP280/BME680 与 SPI 变体、BME280 SPI、SGP30、INA226、LIS3DH、HMC5883L/QMC5883L、SCD40/41、MPU6500/9250 的读数变化、物理输入越界拒绝、地址/片选错误；MPU 加速度寄存器饱和；ILI9488 18-bit SPI 边缘像素、屏外坐标与断电写入（UNO 默认 HWSPI；C3 默认 HWSPI direct GPIO 反例保留）。SGP30 使用 Adafruit 2.0.3，SCD40/41 使用 Sensirion 1.1.0（按库整数截断公式断言，并独立核 raw 字）。HMC5883L 明确区分手册原始码与 Adafruit 库历史换算系数；MPU9250 只验证已建模 IMU，不冒充 AK8963 磁力计。

sim/register-pins.test.mjs 与 sim/register-pins.firmware.test.mjs：四颗描述式引脚芯片的网络/寄存器行为，以及 Adafruit 库在 UNO 的真实 GPIO/ADC 读回、地址错误和断电 NACK。

sim/esp-adc-spec.mjs: ESP ADC 读数的规格判据（各芯片规格书 ADC Calibration Results 表，12 dB：有效量程与校准后总误差；量程外只要求钳在量程顶附近），ADC 断言按它判，不抄运行读数。
jobs-default.test.mjs: 缺省构建并发数：空闲内存少时按 ⌊空闲 / 800 MiB⌋ 降、不超过核数、至少 1；显式 ITERB_JOBS / config.json 优先（环境变量胜过配置文件），没给时配置为 null。
sim/adc.test.mjs：AVR 板型 A6/A7 模拟专用、UNO 不暴露；ESP 芯片 ADC 边界、板卡别名及固件拒绝帧。sim/adc.firmware.test.mjs：固定 AVR/ESP SDK 的实际固件采样（AVR 的 A6/A7 只跑 Nano，旧引导程序与 Pro 走同一 profile）、C3 ADC2 默认限制、经典 ESP32 软件锁与 S3 仲裁边界；esp-emu 焊盘电压（C3/S3 上 adc_oneshot_read 与 analogRead 读同一值并跟随变化、S3 adc_continuous、同一电路两次运行逐项相同；esp_adc_pad / esp_adc_continuous 草图）（ITERB_E2E=1）。

sim/ab-model-reuse.test.mjs: keypad 拓扑复用/ghost/短路恢复/掉电与 h-bridge 精确边沿。
sim/display-audio-performance.test.mjs: DCS/SSD1680 编码失效与快照隔离、I2S混合读取及队列压缩。
sim/device-interfaces-performance.test.mjs: 分片协议/console、UART背压/波特率/reset、peer批次与VC0706快照。
sim/tof.test.mjs / sim/tof.firmware.test.mjs: ToF 模型 I2C、时序、供电离线回归与真实固件用例，含 STM32 两颗同址器件改址、寄存器读回、1/2/3 字节读取后立即发起探测并核对总线完整事务（固件用例仅 ITERB_E2E=1）。

> L2 | 父级: ../AGENTS.md

`sim/models.firmware.test.mjs` 另以 RTClib 实测整机掉电后 RTC 后备电池续走；无后备电池的对照在复电后呈现失电标志与复位时间。

`sim/bus-gate.firmware.test.mjs` 验证 I2C 中途失电只移除此目标、恢复后重新寻址。Uno 固件同时核对 EN、A/B 两侧电源控制下的 I2C ACK 与 SPI MISO。`sim/adc.firmware.test.mjs` 验证 C3 合法 ADC1 的输入变化能触发高有效震动脉冲，并核对 MCU 的 PWM 占空比。

build.test.mjs/objcache.test.mjs：GCC 发现参数优化、自定义/传统配方保留、日志命令不变但实际 argv 变化时缓存失效；ASCII 配方夹具不依赖可能含中文的系统 TEMP。

index-refill.test.mjs: 索引缺失补取与瞬时重试（假 fetch）：首次部分失败后查不到的平台 / builtin 工具补取缺的索引（已缓存的不重取）、补取仍失败报 INDEX_UNAVAILABLE 列出失败源且每个上下文只补一次、索引齐全时照旧 PLATFORM_UNKNOWN / TOOL_UNKNOWN 且不联网、补取中取消抛 ABORTED、单源瞬时 503/超时重试成功且全部超时报 timed out。
store.test.mjs: 版本库并存与 A/B/A 锁视图、空锁、冲突锁拒绝、离线迁移恢复、并发安装与独立取消。
discover-cache.test.mjs 新增跨项目/设备仿真共享，以及本地头文件内容、遮蔽和宏变化失效检查。

成员清单
sim-phase3-physical-rf.test.mjs: Phase 3A 闭环物理/射频离线回归（opto-coupler 延时与通道、analog-conditioner 比较器/PWM-电压/传感器放大、world/rf-air OOK/NEC IR/双 nRF24L01/LoRa 通道）。
sim-phase3-can-lora.test.mjs: Phase 3B 共享 CAN 2.0B 总线、`can-transceiver` 与 Semtech `sx127x` LoRa（含双节点 `rfAir.lora` 闭环）离线回归。
sim-phase3-ic-pack.test.mjs: Phase 3C 7 颗高频 IC（tca9548a、hc165、mcp3008、pcf8591、hlw8012、bl0942、ht16k33）与 TM1621B 离线回归。
sim-phase3-renode.test.mjs: Phase 3D Renode `nrf52840`/STM32 扩展档案、`uartsOf`、`renodeScript` 与 5 大引擎受控时钟边界离线回归。
sim-described-phase2.test.mjs: Phase 2B described 引擎 5 项协议升级（spi-sensor 内联、spi.addrBytes=2 大端/小端、spi.statusByte、i2c.pec=true SMBus CRC-8、readLenFrom 与 gatePin 及形状验证器）、nsht30、icm20948/icm20948-spi（4-Bank REG_BANK_SEL + AK09916 磁力计）与 5 颗伴生 SPI 模型（bmp388-spi、ens160-spi、lis3dh-spi、mpu6500-spi、ms5611-spi）离线回归。
sim/check-failfast.test.mjs: 断言确定失败后保留同刻探针、停止后续刺激，网络豁免与窗口边界保持原判据。
sim/oled-frame-cache.test.mjs: SSD1306/SH1106 像素帧缓存的显存、映射、复位失效和返回对象隔离。
ascii-home.test.mjs: Windows 非 ASCII ITERB_HOME（含空格与中文）走同一 ASCII alias（多次调用、多进程并发一致，不留暂存目录，空根重建）、ASCII 原样、真实路径 ASCII 用真实路径、已是 alias 幂等、junction 指向别处或多余条目报 HOME_ALIAS_CONFLICT 且不删除；路径映射写时复制、错误与日志还原；假平台 ITERB_FAKE_ASCII_ONLY 扮演 GNU ld：不经 alias 链接失败、经 alias 成功且结果/事件/错误只见宿主路径。
package-paths.test.mjs: 已安装平台/工具的 Windows 联接路径规范化、非 ASCII 真实目标保留 ASCII 别名、按需安装与只读复用归属、实例缓存隔离、实际命令与缓存身份一致。
runtime-info.test.mjs: 无上下文身份 API/CLI、路径与缓存无关、源码/元数据原始字节敏感、摘要序列规则、链接及读取失败回归。
sim/capabilities.test.mjs: 仅本地板卡元数据查询（含 lifecycle.lightSleep 按芯片：C3 原生、其余带实测事实）AVR/S3/RP2040/STM32/QEMU 生命周期；无后端或无设备端口如实拒绝电源控制，保留旧字段；随机数种子能力 random（ESP32 族经替身生效，QEMU 只有序列可复现，其余引擎与无模拟器说明种子不适用、不声明可复现）。；深睡与固件重启能力（lifecycle.deepSleep / lightSleep / firmwareRestart）按引擎与芯片声明；ESP 能力缺口（C6 接 ble-central、经典 ESP32 接 wifi-ap / wifi-client）用真实端口工厂与世界装配在固件上电前 SIM_DEVICE_UNSUPPORTED，有该能力的芯片照常装配（取代三条只为得到这个结论而编译固件的用例）。
sim/lan-client.test.mjs: 主动 HTTP 客户端离线协议回归：请求编码、Basic Auth、UTF-8、分段 chunked/临时响应、失败结局与刺激校验。
sim/mqtt.test.mjs: 虚拟 MQTT broker 离线回归：报文编解码与违规判定、主题匹配、认证/协议级别/标识、保活、QoS 0/1/2、保留与遗嘱、持久会话、历史上限，wifi-ap 上 broker 端口与 HTTP 应答共用的 TCP 发送路径（窗口/MSS、零窗口停发、大正文完整）、域名、TLS 如实拒绝与动作/参数校验；固件丢段时虚拟主机 1 s 后从最早未确认字节重传、再丢加倍、全部确认后不再重传。
sim/virtual-host.firmware.test.mjs: ESP32-C3 真实 HTTPClient 慢读 32000 字节正文（远大于 lwIP 接收窗口），逐行核对完整无错位；虚拟主机 TCP 发送路径按窗口与 MSS 的固件证据；ITERB_E2E=1 开启。
sim/mqtt.firmware.test.mjs: ESP32-C3 真实 PubSubClient 固件经虚拟 broker（broker 在主机侧与芯片无关，不再换 S3 重跑）：按域名连接、用户名口令、遗嘱与保留、定时遥测、保活、场景注入命令切 GPIO5 并回报；口令错 CONNACK 4；ITERB_E2E=1 开启。
sim/net-replay.firmware.test.mjs: 联网仿真可复现的固件级证据（ESP32-C3）：BLE 每 10 ms 通知、BLE 读写订阅、Wi-Fi STA 的 DNS/HTTP/UDP、PubSubClient 经虚拟 broker，各跑两次再加一次主机负载，对端事件时间线、最终状态与串口逐值相同（sketches/esp_ble_tick）。
sim/lan-client.firmware.test.mjs: ESP32-C3 真实 WebServer 的 GET/POST/认证/GPIO 因果与 wifi-ap 对只开 softAP 的固件 no-station；ITERB_E2E=1 开启。
sim/wifi-client.test.mjs: 虚拟手机离线协议回归（2026-11-20）：只认驱动握手事件且 SSID 相同才关联、各 reason、地址只来自固件 DHCP 应答与重发间隔、先 ARP 再 TCP、not-associated / no-lease、重启 / AP 停止 / 站点离开 / 断电离开网络，hostlink 的 n / m 帧。
sim/softap-client.firmware.test.mjs: 虚拟手机连真实固件热点（2026-11-20）：C3 / S3 WebServer、C3 ESPAsyncWebServer、TB6612 小车命令与 500 ms 自动停车、错误口令与 SSID 不同连不上、没开 AP 的固件 no-ap（经典 ESP32 拒绝虚拟手机的能力判定在 capabilities.test.mjs）；ITERB_E2E=1 开启。
sim/switch-actuator.firmware.test.mjs: UNO 与 ESP32-C3 真实 GPIO 固件驱动低有效蜂鸣器与高有效继电器，分别记录 150 ms、350 ms 两次工作区间；经典 ESP32（QEMU）只验证墙钟标记；ITERB_E2E=1 开启。
properties.test.mjs: 属性解析、宿主覆盖、菜单、嵌套展开、命令切分（含空参数丢弃）、配方字典序、FQBN、USB 识别。
store.test.mjs: 版本比较、宿主回退、校验和格式、tar.gz/zip 零依赖解包（符号链接、可执行位、路径穿越与逃逸链接拒绝），夹具现场生成；取消中的下载及时 ABORTED 且不留 .part/锁、整文件流式哈希校验零二次读盘与 206/416 回退 hashFile 复验、断点续传（镜像中断由下一个源 Range 接续、全部源网络失败保留 .part 下次续、校验不符作废）、HTTP 429/408 重试与 404 不重试、内部 ABORT_ERR 格式化为 timed out、ensureTools/ensureReferencedTools 多工具受控并发下载与去重、死进程的锁与暂存被回收、活进程的锁照常阻塞并报 STORE_LOCK_BUSY、等锁可取消、回收不放进两个持有者。
prepare.test.mjs: prepare 离线回归（假索引 + 现造归档）：build:true 只装编译配方引用的工具、plan 下载清单（平台先报、完整清单含平台，fileName 与 progress label 一致、bytes 为索引字节数之和）、全部已装时清单为空不下载、不带 build 不装编译工具；mirror export 的树（归档 + 索引快照 + manifest）在上游全部不可达时足以装好同一块板、库索引取自快照。
build.test.mjs: 原型生成、.ino 合并形状、sketch 命名规则、depfile 解析、bootloader 合并（覆盖语义、.bin bootloader、规范化 HEX）、锁文件版本与漂移判定。
native.test.mjs: esptool 替身参数判定、merge-bin 填充、合成 ELF 的 elf2image 与真 esptool 5.3.1 黄金 sha256 一致（esp32 + esp32c6）、builtin 按标记识别真 esptool、gen_esp32part 记忆的键与不记忆的情形。
cmd-shell.test.mjs: cmd /c 子集：接管与交还的判定；Windows 上 ESP32 3.3.x 全部钩子形态与真 cmd.exe 对同一初始状态的结果逐字节一致（含 COPY 保留源修改时间、^Z/NUL 二进制内容、空格与中文路径）。
debug.test.mjs: 真板调试配置语义（additional_config 合并、cortex-debug 数组、OpenOCD 参数），数据取自 esp32 平台真实写法。
objcache.test.mjs: 全局目标文件缓存（假编译器）：键对命令、@参数文件、工具链身份、GCC 环境变量敏感，对构建目录/sketch 目录不敏感；库头文件、依赖库头文件、sketch 头文件变了不命中；可变 include 目录新增文件换键；嵌入构建目录的目标只在同一构建目录命中；嵌入路径的识别（UTF-8、GBK、? 替换、GBK 尾字节为 \、相对写法连带 cwd、压缩调试节）；中文构建目录作 cwd：未映射时按 GBK 嵌入、不共用，-fdebug-prefix-map 映射后设备版 → 仿真版 → 另一项目复用且与现编逐字节相同；映射选项在键里归一化；unitCommand 只对 GCC 系编译器、只在中文构建目录加映射（Windows）；构建中被改的依赖不入缓存；跨构建目录、跨项目复用逐字节相同；6 个并行构建同一单元全部成功且只发布一个条目；项目导入的库不同（{includes} 不同）时：多出不相干的库命中且与无缓存编译逐字节相同，遮蔽同名头文件 / 让 __has_include 变真 / 宏算出的 #include / 换库版本目录都不命中，不同库目录列表的项目并发编译同一单元各得正确产物；unitCommand 的 shared 渲染与 GCC -MD；命中把键目录标记为最近使用；容量淘汰与并发读 / 发布同一条目竞争时构建不失败、产物正确。；发布完整性：被杀的发布者留下的暂存（清单与半截目标文件自洽）不被当成条目，两个进程同时发布同一条目最终一个完整条目、无暂存残留。
gc-build-scope.test.mjs: gc({scope:'build'})（iterb gc --build）：不看上限与最近使用清掉全部未占用的构建目录与 objects/discovery 键目录，构建持锁与仿真占用的目录不等待地跳过、扫描后被用到的键还原，downloads（含 .part 与锁）/packages/libraries/cache/core/可能被取代的工具不动，与 all 同给或未知 scope 报 USAGE，api.gc 同一路径。
cache-limit.test.mjs: 全局目标文件 + 发现缓存容量上限：超限按最久未用的键目录淘汰到不超过、宽限期内用过的不动（可暂时超出）、Windows 正被打开的不动；ITERB_CACHE_LIMIT / config.json cacheLimit（缺省 2 GiB、0 不设、写错 USAGE）；gc 缺省淘汰到上限并收 .evict-* 残留，gc --all 清 cache/objects；cache/builds 的构建目录与两个缓存合计按最近使用淘汰、宽限期内不动、占用中（useBuildDir）淘汰与 gc 都不动、死进程的占用标记不算并被 gc 收走、别处的构建目录不管，临时目录 sketch 的真实构建淘汰旧构建目录而保留自己的；构建持有的 <buildDir>.lock 使淘汰与 gc 不等待地跳过该目录、死进程的锁不算，仿真登记占用要等同目录的构建。
test-sim-list.test.mjs: test/sim 里每个 *.firmware.test.mjs 都列在 npm run test:sim 的手写清单里（db-*.firmware、i2s-clock、ledc-tb6612 曾漏登记，全量 test:sim 从未跑过它们）。
discover-cache.test.mjs: 依赖发现缓存（假预处理器）：改内嵌网页原始字符串里的 CSS 零预处理；没跑完的预处理让构建失败且不入缓存、环境恢复改一行即导入库；非缺头文件报错继续不缓存；同环境改普通代码零预处理；库原地换版本、换安装位置不复用旧结论；末尾 #define 改动零预处理、喂给 #if 的重新解析、自包含源文件按整份骨架；作废的推测也入缓存（无改动零预处理）；推测链走错不改结果；库源文件的结论被多导入了不相干库的项目复用（零预处理），先导入的库提供了它找的头文件时不复用旧结论（与无缓存发现结果相同）；推测链按编译器 -H 顺序：库头文件死分支里的 #include 不让推测各步带上那个库（只有排序用的那一次带），__has_include / 宏算出的 #include / 同名头文件遮蔽时结论与串行算法相同；全局命中把键目录标记为最近使用。
build-dir-lock.test.mjs: 构建目录跨进程互斥（两个子进程、假平台挂起编译）：同一构建目录上后来的构建在前一个持有期间既不编译也不结束，放行后两个都成功、后一个复用（不再链接），锁已释放。
early-sketch.test.mjs: sketch 提前编译（假平台的时序标记）：sketch 编译错误在慢的库源文件发现结束前报出（事件顺序断言）、慢预处理器被结束；正常工程的 sketch 在发现期间编好并被 sketch 阶段采纳（只编一次、与关掉提前编译的串行构建逐字节相同、记下最终 include 集），无改动重编不提前编译；__has_include 可能被后来的库改变时不提前报错；宿主取消时没有残留进程与登记；追加目录不变式的路径后缀遮蔽。
search.test.mjs: include 搜索链缩短（假目录树，内建目录直接给）：同名头文件、#include_next、__has_include、开头的 ..、.gch、不存在的目录、可变目录都保留，只拿掉不可变且无闭包名字的目录；宏算出的名字、.. 夹在中间、未知搜索选项、额外输入不缩短；@参数文件（-iprefix/-iwithprefixbefore）按原位置改写、libiberty 切分往返；引号形式先找所在目录、-include 先找 cwd；运行期间可变输入变了 stale、runSearched 以原命令为准；跨进程持久化 search-index（builtin/fixedListings/fixedNames）命中验证、严禁持久化可变路径、损坏 JSON/版本不匹配/stat 变化/只读目录安全回退；ITERB_TEST_GCC 指向真 GCC 时 -E -H 输出逐字节相同。
espemu-load.test.mjs: esp-emu 包装模块加载离线回归：内容寻址 esp_emu.iterb-wrapped.<sha256前12位>.mjs 生成与跨进程复用不重写、内容篡改原子修复、CONSOLE_BINDING/__iterbSetLog 拦截日志、并发单实例初始化与不可写路径回退 data: URL。
discover-skeleton.test.mjs: 发现缓存键的预处理骨架；includeLookups 的字面查找名、宏算出的名字返回 null、#define __has_include(x) 不算查找。
progress.test.mjs: 结构化进度事件（假平台：node 假工具扮演预处理器/编译器/ar/链接器/objcopy，现造 tar.gz + 假 fetch）：冷构建 phase 顺序与各编译阶段最终 units 计数、无改动重编没有 link/image 且单元 upToDate、另一构建目录 restored；设备版与仿真版并行构建的 variant 可区分、共同库单元合计只编一次；units 节流（假时钟）；simtime 速率/目标（假时钟）与 avr8js 实跑；eventLogger 形状与宿主残缺日志对象补全；事件不含绝对路径。
sim-adopt.test.mjs: 额外编译单元（固件替身）排在 sketch 之前链接、sketch 与库的目标文件顺序与设备构建相同（假链接器的命令行）；按需链接单元（onDemandSources）经 recipe.ar.pattern 归档进 extras/on-demand.a、排在全部目标文件之后且不直接链接，无改动重编不重归档、链接戳命中，身份只在有按需单元时带上它；仿真采用设备构建（假平台）：同一份源码另一个 sketch 目录直接采用（零编译单元、产物在设备构建目录、reuseArtifact 通过）；源码、属性、可变库目录内容、产物改写、没有身份或实际工具目录变化时都不采用并列出 differs；构建身份不随构建目录/sketch 位置变；simulationBuildPlan 的 sameAsDevice。
fake-platform.mjs: 共享夹具（非测试）：离线假平台的索引/归档假 fetch 与预装好的 fakeContext（可选 verbose：事件里带每条配方命令），progress 与 sim-adopt 共用。
early-libraries.test.mjs: 两遍合一遍（假平台：假编译器与假预处理器走同一遍预处理、-H 列头文件）：库源文件发现期间编译一次、库阶段采纳不重编、与串行流水线逐字节相同、记最终 include 集，无改动重编不编译；后导入的库目录有同名文件时采纳被拒、库阶段重编；编译报非缺失头文件错误时发现照常预处理、库阶段以同样的错误失败；discovery 逐文件进度（冷构建 probed/compiled、热构建 cached）；samePreprocessing 成立与不成立。
inflight.test.mjs: 同一进程并行构建（假编译器/预处理器，闸门控制时序）：冷缓存两个构建共同单元只编一次另一边等它后复制（shared，不算 restored）；等待中的 units 事件报 waiting/waitingFor，之后的构建才是 restored；并行发现里等了别人预处理的文件在 discovery 进度里记 shared；领头者失败、被取消时跟随者自己编；跟随者等待中取消立即 ABORTED、登记清空；条目上下文不符时跟随者编；直接键相同而源内容不同（设备/仿真暂存 sketch）不等待、并行编译；源文件入不了缓存时不登记不等待；jobs=1 不死锁；子进程并发不超过共用上限，取消/失败归还槽；jobLimit 与 processJobLimit 语义；并行依赖发现每步预处理只跑一次。
discovery.test.mjs: 1200 bps 复位后等烧录口（新端口优先、3 s 后原端口回归、超时回原端口、枚举错误外传），假时钟 + 假枚举。
cli.test.mjs: parseArgs、help、未知命令退出码 2、--json 错误信封；sim --seed 写进帮助，不是非负安全整数时在构建前报 USAGE。
data.test.mjs: 文件系统镜像离线回归：data 请求规范化、ESP-IDF 分区表解析与选择、flash 大小、平台常量读取、源目录快照（联接/链接、忽略项、名长与路径上限）、ESP8266 布局与容量门禁、上传配方地址替换、仿真 Flash 叠加。
sim/media-roots.test.mjs: 宿主文件边界离线回归：vc0706 frame 的 file 只读 mediaRoots 之内的文件（相对 / 绝对、调度前读出），.. 逃逸、根外绝对路径、指向根外的 junction 与文件符号链接（建不了时跳过并写明原因）、UNC/设备路径、没配置根目录都 SIM_CIRCUIT_INVALID，内联 data 不受影响；mediaRoots 不合法在构建前 USAGE。
sim/i2s-clock.firmware.test.mjs: C3/S3 上 ESP_I2S 的通道状态机：800 个 8 kHz 采样按 I2S 时钟占 100 ms，BCLK 512 kHz / WS 8 kHz（peripheralClock）只在 enable 到 end() 之间，end() 不阻塞、重开照常（ITERB_E2E=1）。
sim/ledc-tb6612.firmware.test.mjs: C3 上 ledcAttach(20 kHz)/ledcWrite 驱动 TB6612 两路的方向、占空比与频率（ITERB_E2E=1）。
sim/action-args.test.mjs: 动作参数合同离线回归：set 以外的每个动作都声明参数校验；缺参数、类型不对、越界在调度前（电路刺激与运行中 send）以 SIM_CIRCUIT_INVALID 失败并点名设备/动作/参数，合法调用照常生效（i2s-mic、analog、button、keypad、rotary-encoder、max30102、vc0706、paj7620）；麦克风与光学采样参数可由设备目录读取；全部设备动作逐参数灌坏值，不在模型里崩溃。
sim/devices.test.mjs: 外设世界离线回归：引脚电气、定时器、电路校验、能力门禁、EdgeMeter 的周期确认（单个间隔只是候选、相差 3 倍以上的相邻间隔不属同一信号）与低有效蜂鸣器的开机毛刺、每类设备的协议语义（含 spi-monitor 的事务切分、多从机 CS、应答、模式比对、截断与掉电，ESP S 帧的模式与 MISO 是否交回，RP2040 16 位帧拆字节；tm1637 按 avishorp 库的 pinMode 位序列：命令、地址、应答、STOP 作废半字节、读键、掉电与上拉，以及经 ESP 行协议 P/G 帧）、ESP 行协议分帧、BLE 控制器、虚拟局域网（含仿真里没有模型的对端：MQTT 等首段记 unanswered、UDP answered）。手动时钟，不需要固件与工具链。
sim/contract.test.mjs: 宿主合同离线回归：启动事实 boot（esp-emu 固件重启算新的一次启动、接不上替身时 unverifiable）；时间窗校验与采样（always/ever/never、事件补采、没走到窗末 = unverifiable）、同一时刻的次序（at 断言 / 探针在该时刻的输入之前，时间窗 [from, to)，定时器阶段 observe → input → settled）、unsupported='report' 的逐设备结论与 unverifiable 断言、整块电路接不上的计划、ok:null 不算失败、level/via、clock、firmware 指纹、墙钟引擎（假“QEMU”进程可控启动耗时）上跟随固件进度的注入不受启动耗时影响、QMP 先停止旧固件、排空写入再上电，取消不启动排队的固件；runQemuPort 返回时它启动过的进程（含关电再开电前的那个）都已退出、QEMU 仿真变体的 CPUFreq 取 IDF 启动频率（换频丢节拍的回归）、esp-emu 整机断电取 flash_state() 再上电用它冷启动（新端口从构建镜像起）、esp-emu 端口释放模拟器后时钟停在最后的仿真时刻（结束时的最终发布不退回 0）、esp-emu 的时间是 cycles() 的增量（芯片时间，双核相同）、run_until 在复位请求处提前返回时在那个周期复位且网格相位不变、越过边界报 deadline-overshoot、不前进报 SIM_ENGINE_BROKEN、模拟器停机以 fault 与 stoppedBy 'fault' 结束（parseFaultReport 解析真实 fault_report）、运行中注入的早到刺激排队与校验；运行种子（非负安全整数，simulate / simulateCmake 在构建前校验，不给为固定默认值）、结果 random 的形状（替身报告种子，不带替身与其余引擎 unverifiable）、每次启动的种子派生（上电 / 固件重启 / 关电再开电各取一个，同一运行种子再跑一遍相同）。
sim/host.test.mjs: 宿主集成补齐离线回归：MCU 引脚观测（pin 事件、PWM 去重、'all'、未知引脚）与引脚断言、只读探针、显示帧面板开关、SSD1680 RAM 选项、LED 浮空不亮、按键板载上下拉、uart-peer、BLE 按句柄与属性表、构建属性合并。
sim/qemu-storage.firmware.test.mjs: 真实 Preferences 提交跨同一次 QEMU 运行的两次整机断电；独立运行和初始镜像不变，取消后无临时镜像残留。
sim/espemu-storage.firmware.test.mjs: 同一份 Preferences 草图在 esp-emu 的 C3/S3 上：受控时钟下两次整机断电计数接续、新运行从 0 起、构建产物不变、simCapabilities 声明保留；另有跟着固件进度的电源循环（看到提交就断电、断电回调里立即上电，同刻生效，计数照样接续）（ITERB_E2E=1）。
sim/same-instant.test.mjs: 运行中注入的同刻追加（假受控端口）：断电回调里立即上电在同一时刻生效、不被关电快进推到终点，断电 → 上电 → 打字按发出顺序同刻生效，回调反馈环在 MAX_FOLLOW_UP_DEPTH 代后 SIM_STIMULUS_LOOP。
sim/host.firmware.test.mjs: 宿主集成固件级证据（UNO）：只有板载 LED 的 Blink（pin 事件 + 引脚时间窗 + 探针 + LED_BUILTIN）、按键模块上拉、uart-peer 经 SoftwareSerial 双向、libraries/properties 透传、simCapabilities；ITERB_E2E=1 时运行。
sim/cpu-trace.test.mjs: CPU 采样诊断离线回归：ELF 函数符号表（已定义、STT_FUNC、有长度，按地址排序）、PC 归属、环形缓冲只留最近 depth 次、各核最后 PC、热点占比与最近 PC。夹具现场生成。
sim/audit.test.mjs: 链接审计离线回归：IDF ADC 驱动（adc_oneshot / adc_continuous）绕开 analogRead 替身；ELF 符号表解析、卡死规则、绕开替身时报错与警告的分界、芯片之间互不串扰。夹具现场生成。
sim/hostlink.test.mjs: 替身逻辑层接管离线回归：I2C 数据字节 NACK 中止写事务并回 [2, n]；重复 PWM 写入保持频率、占空比和相位；启动事实（没有 Z 帧 = 没进 setup()，每次启动重新算）；随机数种子（r 帧的 64 位小端回复、bootSeed 对照 SplitMix64 公开参考输出、每次启动各自的种子、不给种子时的固定默认值）；主机 → 固件字节流限流（hostInput：超过 UART 接收 FIFO 128 字节的回复按段写、段尾 '+'、等固件的 + 帧再写下一段，任何时刻在途不超过 FIFO，控制台字节排在回复行之后，放得下的回复与不限流的 esp-emu 仍是一次写入，关电丢掉待写的段；经端口的 255 字节 HCI 事件完整到达）；IDF RMT 字节编码帧、同引脚帧排队、pulseIn 与 DHT 逻辑读取、第二路串口收发与节拍、UART0 引脚拒绝；屏上文字帧（GFX 拼段、换行、覆盖、缓冲面刷新、括号归属、U8g2 参考点与字号、text 断言目标、可观测判定）。
sim/described-sensors.test.mjs: 第二批内置描述文件离线回归：SHT4x（时序、加热器、序列号、软复位 1 ms 上限之内的命令照常执行并计 unmodeled）、SHT2x/HTU21D（软复位 15 ms 上限同上、CRC 例题、SHT21 例值 0x6352/0x64、hold/no-hold、用户寄存器与分辨率、OTP 重载、软复位保留加热器）、HDC1080（ID、写指针触发、NACK 到完成、MODE/TRES/HRES、RST）、ADS1115/ADS1015（8583h、单次 OS、差分、PGA、钳位、连续模式新配置下一次生效、12 位左对齐）、INA3221（ID、−80 mV = C180h、递推平均、临界标志读清、单次/掉电、分流和）、ADXL345（ID、首样 τ + 1.1 ms、DATA_READY/Overrun、全分辨率/10 位/左对齐/偏移/钳位/高速率 LSB）、SGP40（表 10 参数字 CRC、忙时整片 NACK、读一次、自检、序列号），以及引擎新形状的编译检查。
sim/described-spi.test.mjs: 描述文件引擎 SPI 离线回归：同一份 adxl345 描述文件经 I2C 与 SPI 对同一寄存器脚本读出与 state 相同；头字节读写/突发/地址位、头字节与写期间不驱动 MISO、没有 MB 的多余字节与 SPI 模式不符计 unmodeled、SPI 位（3 线）与未接 miso 不驱动、掉电结束事务、SPI 声明形状问题编译时列出。
sim/described-spi.firmware.test.mjs: UNO/C3 真 SparkFun ADXL345 Arduino Library 1.0.0 经硬件 SPI（SPI_MODE3）读 adxl345-spi：单字节读写、6 字节 MB 读、DATA_READY/Overrun 读清、改加速度、偏移寄存器；ITERB_E2E=1 启用。
sim/described.test.mjs: 描述文件引擎离线回归：SHT3x（CRC 例题、单次/延展/周期/Fetch/Break、状态寄存器、软复位、nRESET）、BH1750（积分窗口、MTreg、单次后掉电、L 量化、饱和）、TMP102（12/13 位补码、饱和、按字节配置、关断与单次、AL 故障队列）、i2c-sensor 内联描述文件（小端、可写位、自动递增、坏描述文件与越界取值启动前失败）、内置描述文件是纯数据。
sim/models.test.mjs: 外设模型离线回归：DS3231（日历进位、12 小时制、读缓冲、闹钟、温度、掉电）、MAX30102（FIFO 指针/溢出/回绕、读后清除、分辨率、温度、槽位）、h-bridge 三颗芯片真值表与 PWM、输入始终不变时的初始状态发布、AVR EEPROM 预置与断电保持（手工汇编的小程序）。
sim/avr-timer.test.mjs: AVR 定时器离线回归：Timer0/1/2 全部快速 PWM 模式的高电平计数（含反相、OCR=0、OCR=TOP）、相位修正对照、CTC 翻转（含 OCR=0）、OCF 置位时刻、写 TCNT 屏蔽匹配、OCR>TOP；上游偏差存证；手工汇编固件经 runAvr 在 D5/D6 的波形。
sim/avr-startup.test.mjs: AVR 上电复位时间（熔丝 → tTOUT + 起振周期，DS40002061B §9）与 runAvr 的复位保持。
sim/avr-startup.firmware.test.mjs: UNO 上电后传感器 350 µs 不应答窗口被复位时间覆盖（ITERB_E2E=1）。
sim/soft-uart.test.mjs: 位翻转串口在停止位结束时交付、提前起始位检测。
sim/avr-usart.test.mjs: AVR USART 发送帧时序与 UDRE/TXC/UCSRA（双缓冲，ATmega328P §20.6）。
sim/rp2040-uart.test.mjs: RP2040 PL011 发送 FIFO 帧时序与 UARTFR。
sim/reply.test.mjs: UART 器件应答时刻规则（devices/reply.mjs）。
sim/e3-peripherals.firmware.test.mjs: UNO 真 Encoder、HX711、Keypad、TinyGPSPlus 与 ST7735/GC9A01、74HC595、TB6612（C3 只跑 HX711：替身 GPIO 位翻转读的代表）；正反计数、带符号码、矩阵扫描和 NMEA 新定位，含掉电/恢复。
sim/e3-libraries.firmware.test.mjs: UNO 固定真实库与板卡核心验 SH1106 完整像素、MPU6050、BME280、AHT10/20、DS1307、INA219；结合设备状态、错址/掉电响应与数值边界。
sim/chip-models.test.mjs: TCS34725、AS5600、BMP388、ENS160、PAJ7620U2 离线回归：命令/寄存器语义、时序、物理量编码、中断、保留地址与手册未定义行为的 unmodeled、掉电 NACK；预期值按规格书独立计算。
sim/chip-models.firmware.test.mjs: SSD1315/SSD1309/72x40 OLED（U8g2、Adafruit SSD1306）与 ST7789V3（Adafruit ST7789）帧与文字，TCS34725、AS5600、BMP388、ENS160、PAJ7620U2 各自最常用的 Arduino 库（版本钉死），只跑 UNO（C3 的文字接管在 firmware.test.mjs）：读到注入值、写配置生效、错误地址与掉电；ITERB_E2E=1 启用，一次跑一个文件。
sim/models.firmware.test.mjs: 外设模型固件级证据：UNO 上 Adafruit RTClib、SparkFun MAX3010x、avishorp TM1637Display（ESP32-C3 同测）、EEPROM 库、analogWrite 驱动 H 桥（D5/D6 快速 PWM 与 D3/D10 相位修正 PWM）、描述文件设备 sht3x/bh1750/tmp102（Adafruit SHT31、claws BH1750、手写 Wire）与 sht4x/hdc1080/ads1115/ina3221/adxl345（手写 Wire）；ESP32-C3 上 DHT22 轮询事件的真实时间戳由 ITERB_E2E=1 启用，文件中以 ESP 变量额外标记的用例另需 ITERB_E2E_ESP=1。
sim/firmware.test.mjs: 外设世界固件级证据：ESP32-S3/C3 全局构造函数里读引脚（调度器启动前）照样拿到回复、进 setup()，卡在构造函数里的固件结果明说 boot.setup false；ESP32-C3 上 Serial.begin() 之前的主机调用不替 sketch 装 UART0 驱动，之后崩溃的 panic 文字（IDF 的完整 Guru Meditation，esp-emu 不拦截 panic）只出现一次（不再两份交错），复位原因 panic；ESP32-C3 上陷阱向量指向空地址再写空指针让 esp-emu 停机：结果带 fault（原因、PC、带符号回溯）与 stoppedBy 'fault'（sketches/esp_vector_fault）；ESP32-S3 全局构造函数里用 float 照常进 setup()（esp-emu 1.1.0 的 CPENABLE 复位与硅片相同）；ESP32-C3 上 Adafruit GFX 与 U8g2 的屏上文字（坐标、字号、归属与像素互证；文字接管家族无关，不再换 S3 重跑）；ESP32-C3/S3 上 I2C 事务按总线时钟占用固件时间（探测 / 无应答 / 写 / 写后读，期望值按协议周期数算出），占线期间让出 CPU（同核低优先级任务得到运行、时长不变；关着中断时不让出、事务照常完成；S3 两条总线同时有事务时各自不短于线上时长）；ESP32-C3/S3 硬件随机数由运行种子决定（草图 esp_random：esp_random、esp_fill_random、未设种子的 random()、randomSeed(analogRead(未接脚))、全局构造函数、定时器中断、两个任务同时取（S3 上两个核）；同一种子串口与时间线逐字节相同、每个数等于独立 SplitMix64 参考实现的期望值，换种子不同，不给种子用默认值，关电再开电第二次启动序列不同而整次运行可复现），经典 ESP32（QEMU）上序列同样由种子决定；ESP32-C3 低有效蜂鸣器（pinMode 毛刺 + 响 0.5 s/停 1.5 s，稳态拉低 = 响，重复后才报 25 %/0.5 Hz）；ESP32-S3 上 Adafruit GFX + ESP32Servo 3.2.1 卡在 attach（库越界读 timerCount[-1]），cpu 采样指到 ESP32PWM::checkFrequencyForSideEffects；ESP32-S3 上先读引脚再 attach 舵机照常返回（同一个越界读碰到的是 sketch 自己的变量，与设备构建相同，不是替身的变量）；真实库编译的固件跑在 UNO、Mega、Pico、ESP32-C3/S3/经典上（spi-monitor：UNO 两只 CS、MODE3 与 LSBFIRST 线上位序、固定 MISO 应答；ESP 三芯片在门槛用例里读 ID 并与彩屏片选互不串账；含宿主合同：UNO 时间窗 + unsupported report + clock/firmware，ESP32-C3 的 level/via 与缺接管入口的逐设备报告（电路有缺省 provisioned 的 wifi-ap，firmware.image 是叠了预置 NVS 的 nvs/flash.bin）；经典 ESP32 走墙钟，按键/回显跟随固件进度注入，BLE 跟着手机的连接、写入、订阅与两个通知结束；ESP32-C3 无头 esp-emu 开 cpu 采样时运行中照样发 simtime、宿主 abort 中途生效）；ESP32-C3 上 PubSubClient 2.8.0 连 10.0.0.7:1883 的结局是 connections 里带 protocol mqtt 的 unanswered，发往无人端口的 UDP 是 answered false；ITERB_E2E=1 时运行（npm run test:sim）。
sim/sleep.test.mjs: 深度睡眠快进与固件重启事实离线回归（另有浅睡：C3 原生回 [0]、记录与 sleptUs、快进窗口内 SLEEP_BATCH、快进与逐片相同、芯片 / 唤醒源 / 波形 / 提前唤醒四种如实停下、关电与重启结束浅睡、QEMU 回 [0]）：主机接管（S3；C3 的 GPIO 唤醒与 esp_deep_sleep_try*）与原生睡眠（esp-emu 1.2.0 的 C3 定时唤醒：z 回 [0]、模拟器请求复位即唤醒、b 回 0、入睡路径 panic 是固件重启）两条路径；定时唤醒准时、睡着时不执行、唤醒复位的 b/j 回复；睡眠中的刺激、断言、探针、设备事件快进与逐片推进逐项相同；GPIO 电平唤醒、ULP 停在入睡时刻、触摸 inert；引脚保持；panic 重启原因；QEMU 式端口回 0；关电结束睡眠。
sim/sleep.firmware.test.mjs: 深度睡眠与浅睡固件级证据（ITERB_E2E=1；浅睡：C3 Arduino loop 4×30 s + 30 min 原生返回、RAM/引脚/esp_timer 连续、睡眠算 sleptUs，GPIO 唤醒与 S3 如实停下，深睡 GPIO 唤醒后浅睡的唤醒原因是定时器）：C3 是 esp-emu 1.2.0 的原生深睡（ROM 打印 rst:0x5、睡眠长度按模拟的 RTC，盆栽固件同样原生），C3 的 GPIO 唤醒与 S3 由主机接管；ESP32-C3/S3 每 30 分钟定时唤醒仿真 2 小时（串口 5 行、RTC_DATA_ATTR 计数递增、唤醒原因 TIMER、复位原因 DEEPSLEEP、墙钟数秒）；C3 深睡 GPIO 与 S3 ext0 按键唤醒、引脚保持与高阻；真实基准盆栽固件不再崩溃重启；崩溃固件是一次 panic 的意外重启。
sim/speaker.firmware.test.mjs: 扬声器“在响”固件级证据：UNO 与 ESP32-C3 的 80 ms tone() 被时间窗 ever active 抓到、没有提示音的窗口失败，时长统计与 tone() 一致。
sim/ble-peripheral.test.mjs: BLE 离线回归：只有 LE 的虚拟控制器（BR/EDR 命令 Unknown HCI Command 并计数、支持命令位图与命令表同源、扩展特性第 1 页来自主机写入、事件掩码、Reset 断链）；ble-peripheral 的扫描（被动 / 主动、窗口、重复过滤、过滤接受列表）、LE Create Connection、ATT 服务器发现 / 读写 / 订阅 / 通知与错误码、运行前校验、一个控制器同时挂手机与外设；经典蓝牙的射频用途与警告。
sim/ble-central.firmware.test.mjs: 固件做 BLE 中心的固件级证据（ESP32-C3，Arduino BLE 库 / NimBLE）：主动扫描找到信标（扫描响应里的名字、RSSI、iBeacon 厂商数据）与外设，连上、读、订阅、收到场景通知、写入被外设记下（ITERB_E2E=1）。
sim/bt-classic.firmware.test.mjs: 经典蓝牙的诚实缺口（ITERB_E2E=1）：经典 ESP32（QEMU）上 BluetoothSerial 固件的 radio.linked 是 bt-classic、warnings 有 driver 'bt-classic' 并列出被拒的 BR/EDR 命令，不接电路也报；ESP32-C3 上同一 sketch 编译失败（硅片没有 BR/EDR）。
sim/ble-uuid.firmware.test.mjs: BLE UUID 等价固件级证据：ESP32-C3 上 128 位定义的 2A37 用 "2a37" 与完整 128 位都订阅得到，不存在的 UUID 是结构化失败。
sim/invariants-power-clock.test.mjs: 电源与时钟不变量（脚本化 esp-emu 的随机断电与批网格两条在 S3 主机接管与 C3 原生睡眠上各跑一遍，同一份合同）（世界层，固定种子随机序列，失败时打印最小复现序列）：受控时钟假 MCU 上（随机序列含器件供电与无电时按键）时钟单调、结束 = 请求时长、关电不执行、每次关→开冷启动（0/1 µs/跨定时器/终点前 1 µs/终点）、探针值等于合同模型、两次运行相同、关电快进 = 逐片推进 = 加无关观测定时器；脚本化 esp-emu 上随机断电与定时深睡交错的 starts / 唤醒时刻 / power-off 结束睡眠 / slept+awake；批网格：主机回复周期、入睡与唤醒不随探针移动。
sim/invariants-power-clock.known.test.mjs: 电源不变量的已知缺陷与合同空白（todo 运行、不 skip，修好的去掉 todo 留作回归）：断电回调里同步上电的同刻生效（e54ed32 缺陷，pump-same-instant 1dba8bc 修复，已是断言）、器件供电与整机供电互不干扰（开关 且 供电来源，已是断言）、保持输入（按键、键盘、编码器开关：按住与供电无关，有电时 pressed 与引脚一致，上电按当时触点重新接上，已是断言）。
sim/invariants-fixtures.mjs: 上面两份的共用件（种子随机数、随机刺激、假 MCU、合同模型、最小化）；不含 test()。
sim/invariants-power-clock.firmware.test.mjs: 电源与时钟不变量的固件级证据（ITERB_E2E=1）：UNO 各种间隔的电源循环、EEPROM 保留、关电无输出、millis 与宿主同速、重跑与加探针逐项相同、回调同刻上电；ESP32-C3 Flash 跨断电与深睡、RTC 只跨深睡、定时唤醒准时、睡眠中断电、终点前上电没进 setup、millis/esp_timer 同速、重跑相同、加探针逐周期相同（批网格：串口、时间线、引脚、睡眠逐项相同）；ESP32-C3/S3 醒着空闲（delay() 为主，CPU 在 WAITI / WFI 里，run_until 停在截止上）加 40 个探针与时间窗断言后 esp_timer、时间线、引脚、启动、深睡、网格点 CPU 采样逐项相同，采样里每个核最热的是空闲等待（S3 两核）；C3 节拍唤醒前后 601 个相位上的输入截止（inv_esp_idle_race）都停得住、都生效。sketches/inv_avr_clock、inv_esp_clock、inv_esp_idle、inv_esp_idle_race。
sim/follow.mjs: 墙钟引擎驱动器 followFirmware(steps)：刺激跟着固件的串口输出与设备事件注入，最后一步满足即 abort('followed')，trace 顺序即因果证据；firmware/boards/contract 共用（node --test 会把它当无用例文件加载，无副作用）。
sim/boards.test.mjs: 创客常用板矩阵（没有芯片分支的接管 DHT/pulseIn、Serial1 只跑 C3/S3/经典，ble/parlio 链接审计只留 C6 一份真实 ELF；含 TFT_eSPI 屏收不到数据、文字层仍被接管；C3/S3/P4 上固件 millis() 与仿真时钟是同一个时钟，sketches/esp_clock；C3 Serial1 写出的字节按波特率到达设备，sketches/esp_uart_tx；write 在 128 字节 FIFO 满后才阻塞、flush 等到最后一个停止位，sketches/esp_uart_flush）：Mega、Leonardo、ESP32 全系、XIAO RP2040；真实 FastLED、DHT、pulseIn、VC0706、MD_MAX72XX、SSD1680、并口 HD44780、I2S 在 ESP32 族与 Pico 上；接不了的组合与链接审计启动前失败（绕开替身的驱动与无关设备同在时只进 warnings，只用旧版 I2S 驱动的固件照常进 setup()，不被冲突检查误判）；ITERB_E2E=1 时运行。
sim/stm32-data.test.mjs: STM32 纯数据离线回归：芯片名归系列、时钟换算、GPIO 寄存器解码与监听过滤、平台描述改写、STM32duino 引脚名表、芯片没有的引脚在装配电路时 SIM_PIN_UNKNOWN（会话端口 createPort 按系列表的端口解析）。
sim/stm32.test.mjs: STM32 固件级证据：Blue Pill 全外设矩阵（含设备模型 NACK 交到固件、SCD4x / SHT4x 官方库读数），Black Pill 只留 GPIO/PWM/ADC/I2C、SPI + I2C 屏、HAL UART DMA 三块，Nucleo 板名引脚，CMake 夹具；ITERB_E2E=1 时运行，再设 ITERB_STM32_PRODUCT=<CubeMX 工程> 跑真实产品固件。
sim/fixtures/cmake_f103/: 最小裸机 CMake 工程，验证 CMake 路线与寄存器级固件。
sim/fixtures/device-io.mjs: 设备模型夹具：手动时钟、引脚/总线回调与事件记录，不经过 MCU 执行引擎。
sim/spi-bus.test.mjs: SPI 接线规则离线回归：总线归 SCK、片选切事务、MOSI 可选（共用时钟线有无 MOSI、软件总线上外来 MOSI、逐设备位流解码、ESP 固件 MOSI 脚、RP2040 查找）。
sim/max6675.test.mjs、sim/max31855.test.mjs、sim/max31865.test.mjs: 三颗 SPI 热电偶 / RTD 转换器的离线手册事实（转换节拍、帧格式、故障位、未定义情形计 unmodeled；MAX31865 另含无效地址读 FFh 不计 unmodeled）。
sim/max6675.firmware.test.mjs、sim/max31855.firmware.test.mjs、sim/max31865.firmware.test.mjs: 对应 Adafruit 库的真实固件证据（ITERB_E2E=1；位翻转、硬件 SPI、UNO 软件 SPI）：MAX31855（硬件 SPI 多字节 transfer）与 MAX31865（beginTransaction SPI_MODE1）UNO / ESP32-C3，MAX6675 只跑 UNO。
sim/wm8960.test.mjs: WM8960 离线手册事实（只写控制口、寄存器复位值与 R15、音量更新位锁存与 dB 换算、时钟树与表 45、保留寄存器/取值计 unmodeled、DACDAT 经枢纽与引脚收下）。
sim/wm8960.firmware.test.mjs: SparkFun WM8960 库 1.0.6 在 UNO / ESP32-C3 上的真实固件证据（ITERB_E2E=1；C3 另经 ESP_I2S 把立体声块送到 DACDAT）。
sim/sequence-checks.test.mjs: 节奏断言离线回归：runs（段数、每段时长、段间间隔）与 mode 'changes'（变化时刻、间隔与趋势）及写法校验。
sim/artifact.test.mjs: 仿真产物复用：源码、产物文件、板卡、sketch、接线方式任一项对不上即 SIM_ARTIFACT_STALE，全部相符才放行。
sim/esp-soft-i2c.test.mjs: ESP GPIO 行协议上的软件 I2C 写事务与 ACK 汇入接线的 I2cBus，硬件 Wire 只投递一次。
core-key.test.mjs: core 缓存键：sketch 目录换位置、换写法不影响键，sketch 头文件内容变了键必变，以 sketch 路径为前缀的其他路径不被误换；编译工作目录入键（构建目录作 cwd 时为占位符）。
recipe-cwd.test.mjs: 配方固定工作目录：另一个调用方 cwd（另一个工作树）里同内容的另一份 sketch，库单元全部从全局目标文件缓存复制、core 缓存命中，目标文件里嵌的是固定工作目录；改了库源文件照样重编；相对写法的 --library 按调用方 cwd 解析。
library-store.test.mjs: 版本化库仓库：多版本并存、精确/空锁、旧布局迁移与恢复、同版本并发安装与独立取消、库索引流式下载/空闲超时/3 次重试/Electron ABORT_ERR 结构化为 INDEX_UNAVAILABLE/冷缓存并发去重、镜像失败记录与 404 不重试、坏 gzip 重试，以及 installLibrary/api.lib/build lockedLibraryArchives 跳过库索引的已校验归档直连快路径。
sim/sketches/: 上述固件的 sketch，每个文件头说明它验证什么。
e2e/data.test.mjs: ITERB_E2E=1 时联网：ESP32-C3 LittleFS 镜像由 mklittlefs 解包回原文件、esp-emu 与 QEMU（经典 ESP32）里固件读出 data/、SPIFFS、ESP8266 boards.txt 布局、结构化错误、上传命令把镜像写到分区偏移。
e2e/uno.test.mjs: ITERB_E2E=1 时联网：空 ITERB_HOME 安装 arduino:avr@1.8.8 → UNO 固件 sha256 与 arduino-cli 一致 → 仿真串口与 D13。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

sim/buffer.test.mjs: 三态缓冲与虚拟网 net:：OE 有效/无效/断电、126 高有效、悬空输入；虚拟网不回灌 MCU；ws2812 经缓冲解码（位翻转与 ESP RMT 两条路径）。
sim/low-side-motor.test.mjs: 低侧开关（N-MOS / NPN）驱动一端 tied 在电源上的 dc-motor：导通 / 关断、正反接、栅极下拉与悬空、续流二极管 brake 与无二极管 coast、PWM 稳态转速、参数校验与目录合同。
sim/low-side-motor.firmware.test.mjs: ESP32-C3 真固件 ledcWrite 经低侧 MOS 驱动 dc-motor（有 / 无续流二极管）的占空比、频率与稳态转速；ITERB_E2E=1 开启。
sim/dc-motor.test.mjs: 直流电机一阶近似（t=τ 63.2%、反转、制动与滑行、圈数积分、电压比例、断电）与 H 桥输出脚真值表、TB6612 PWM 经虚拟网的按占空比转速；DRV8837/A4950 全部输入行、DRV8837 nSLEEP 下拉与 tied、tied 的校验、IBT-2 两个半桥各自使能、L298P DIR/PWM 的方向与占空比、chipsBy 目录。
sim/digital-modules.test.mjs: digital-sensor 输出级（集电极开路 + 板载上拉随模块电源、推挽、有效电平、断电释放与恢复）、touch-key（0.5 s 稳定时间、220/60 ms 响应、12 s 快速保持、AHLB/TOG、短触摸、MOTB 100 s、断电重启稳定时间）、pir（AS312 缺省时序、BISS0001 不可重复触发、断电）、timing-relay（定时、不可重复触发、触发保持、高电平触发、悬空、断电）。
sim/generic-a.firmware.test.mjs: UNO 真实固件（只用 Arduino 核心 API）读 LM393 DO 的 INT0 下降沿、TTP223、AS312，驱动 NE555 继电器板、L298P DIR/PWM 叠插板带 dc-motor 与 DRV8837（tied nSLEEP）；串口时刻与器件断言一致；ITERB_E2E=1 开启。
sim/onewire-logic.test.mjs: ESP 上 1-Wire 逻辑时隙（o 帧）：复位应答、上电 +85 °C 暂存器与 CRC、转换忙/完成按固件时间、按替身同一算法搜索两只探头、MATCH ROM 分别读、无模型引脚回 [0, 0]。
sim/serial-timeline.test.mjs: 串口时间线按行切段、首字符固件时刻、跨批次半行、拼接即原文、段数上限 truncated。
sim/button-timing.test.mjs: 手动固件时钟下的最短脉冲、长按、精确短脉冲、重按与掉电清场。
sim-uart-described.test.mjs: Phase 2A 离线回归：RS-485 autoDirection 自动流控收发/无回显/冲突/互斥接线拒建与默认合同保持、收发器芯片别名与速率上限、uart-described 引擎 4 种校验和与 10 种物理量编解码、uart-sensor 内联描述符及 modbus-meter/ndir-gas/mmwave-radar/dy-player 四款内置模型真实串口帧收发与状态输出。
sim-displays-phase2.test.mjs: Phase 2C 显示器全量离线回归：gc9a01 默认 flip-x（含四向 MADCTL 旋转）与 ili9488 normal 合同、st7789 ST7789V2、st7796s、ili9225、ssd1327（I2C/SPI）、ssd1331、ssd1322、ch1115（I2C/SPI）、uc8151、jd79667、st7920、uc1701 的真实像素帧、状态观测、快照隔离与边界校验。
sim-touch.test.mjs: 三大触摸控制器（xpt2046、ft6236、gt911）全量离线回归：SPI 24/16 时钟及位翻转读回、I2C 0x38 寄存器与低脉冲 INT、I2C 16 位大端 0x5D/0x14 寄存器与清缓冲/RST 选址、标准 touch/release 动作与参数模糊校验。
sim-ethernet.test.mjs: 有线以太网 SPI 控制器离线回归（W5500 与 ENC28J60）：目录/观测/动作参数校验、W5500 VDM/FDM SPI 协议与 VERSIONR/PHYCFGR/8-Socket/窗口流控/DHCP/DNS/NTP/HTTP/MQTT/TCP-Echo/UDP-Echo/Server LISTEN、ENC28J60 SPI 操作码/Bank 0..3/MAC-MII 哑字节/PHY/DMA/6B RX 状态向量+CRC-32/ERX 环回绕溢出/ARP+DHCP+ICMP+DNS+UDP+TCP+HTTP+MQTT+request。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
