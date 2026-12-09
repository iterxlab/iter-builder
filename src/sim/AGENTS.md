# sim/

> L2 | 父级: ../AGENTS.md

simulate/prepareSimulation 的内部构建透传 lockedLibraries 与 lockedLibraryArchives，设备与仿真构建共享版本库和依赖发现缓存；内部构建带 variant 'sim'（进度事件与并行的设备构建区分）。

成员清单
index.mjs: 仿真入口 simulate() 与 prepareSimulation()（构建一次得到仿真产物，simulate({artifact}) 只运行，运行前核对源码与产物指纹，不符报 SIM_ARTIFACT_STALE；给了 deviceBuild 时按构建身份逐项核对，相同且产物未改写就采用设备构建、不编译，否则照常构建并记 differs）、simulationBuildPlan()（不构建：仿真构建是否就是设备构建 sameAsDevice）；devices/index、world/circuit、world/world、5 套仿真引擎（avr/espemu/qemu/renode/rp2040）与 build/cmake 均按需懒加载（无电路仿真、prepareSimulation、simulationBuildPlan 与单引擎仿真零无关引擎和设备模型解析开销）；先构建（ESP32 自动切仿真变体：DIO Flash 仅 QEMU（esp-emu 直接跑 QIO，仿真与设备构建共用 core 缓存）、P4 v3 芯片版本、经典 ESP32（QEMU）的 CPUFreq 取平台 sdkconfig 的 IDF 启动频率——QEMU 换频时 CCOUNT 跳变丢 FreeRTOS 节拍，第三方缺陷的临时缓解，FIXME 在 SIM_OPTIONS；接电路时再链接固件替身并做链接审计），再按 build.mcu / build.chip / 板卡档案选引擎，不支持的芯片诚实返回 SIM_UNSUPPORTED；
  lifecycle（simCapabilities）另有 deepSleep（esp-emu 接电路：快进、按芯片的唤醒源、RTC 内存保留的临时缓解说明；QEMU 墙钟不快进）、lightSleep（esp-emu 接电路：C3 定时唤醒原生、其余芯片 / 唤醒源 / 还在跑的波形如实停在入睡时刻，lightSleepCaps）、firmwareRestart（esp-emu 报重启与 panic，QEMU 只报 panic）；
  结果 sleep（sleepResult：esp-emu 接电路时每次深睡的起止虚拟时刻、唤醒源、是否快进）与 boot.restarts / boot.panics（esp/boot.mjs），见 HOST_CONTRACT §18。
  会话层：--until 命中即停、--expect 断言（SIM_EXPECTATION_FAILED，ok:null 的“查不了”不算失败）、--gdb 远程调试（按编译器前缀挑同架构 gdb 并按需安装）、--circuit 外设世界、外部 signal / Ctrl+C 体面收尾。
  宿主合同（docs/HOST_CONTRACT.md）：unsupported='report' 把接不了的设备列入 unsupported[]（整块电路接不上时固件用设备构建无电路运行）；platformVersion 透传给 build；
  结果带 clock（CLOCKS 表：QEMU 墙钟不可控）与 firmware（IMAGES 表：引擎实际运行的 elf / 镜像 sha256）、probes（只读探针）；libraries / properties 透传给内部 build（mergeProperties：替身属性接在调用方同名属性后面）。
  simCapabilities：按 FQBN 只解析板卡，给出 iterb.sim-capabilities/1、引擎、时钟、电路能否接、端口能力（ENGINE_CAPS：各引擎导出的同一张能力表）、可承载的设备类型与 EEPROM 容量；lifecycleOf 声明公共 reset 不支持、电源能力与设备端口同源、AVR EEPROM 和经典 ESP32/QEMU 已提交的 Flash 写入在同次运行内跨电源循环保留；esp-emu WASM 无物理 Flash 读取接口。
  data：esp-emu / QEMU（整片 Flash 引擎）把文件系统镜像叠到分区偏移（data/flash.bin），其余引擎 SIM_DATA_UNSUPPORTED；provisioned 的 wifi-ap 同样叠一页 NVS（Wi-Fi 凭据，esp/provision.mjs，没有 data 时写 nvs/flash.bin）。
  boot：给了电路就有的启动事实（bootResult：ESP 族替身在 setup() 入口报到，最后一次启动后没进 setup() 时 boot.setup false 并有 driver 'boot' 的警告；其余引擎 unverifiable）。
  seed / random：运行种子（seedOf：非负安全整数，不给为固定默认值 0，不合法在构建前报 USAGE）经引擎交给 ESP 端口的 port.random；结果的 random 每次都有（randomResult：ESP32 族接电路时 {level 'library', via 'hal-shim', seed}，
  固件的硬件随机数由替身换成只由种子决定的序列；不带替身的运行与其余引擎 seed: null + unverifiable + 原因，调用方明说了种子却用不上时另写一条 info）。simCapabilities 的 random（randomCaps）声明种子是否生效、序列与时序各自是否可复现。
  radio：ESP32 族结果的射频事实（radioResult：链进的用途、固件凭据及其来源、关联结果、预置的存储）。

clocks.mjs: 引擎的时钟事实 CLOCKS；仿真结果、板卡能力与设备目录共用。
simtime.mjs: 运行进度出口 simClock(log, {targetMs, clock})(read) → stop：引擎开跑时传入读仿真时刻的函数，约每秒（墙钟，unref 定时器）发 simtime {clock, virtualMs, targetMs, speed}，stop 时再发最终值；clock 按 CLOCKS（可控 = 'virtual'，QEMU = 'wall'）；NO_SIMTIME 是引擎被直接调用时的缺省。无电路的 Renode 板运行中读不到时刻，不发。

子模块
engines/ - 各仿真引擎（avr8js、esp-emu、Espressif QEMU、rp2040js、Renode），每个引擎自管下载、校验与运行
world/ - 引擎无关的电路世界：McuPort 合同、总线、接线、电路数据、刺激时间线、MCU 引脚观测、断言与探针
devices/ - 纯逻辑设备模型（显示、灯、舵机、电机驱动、音频、摄像头、传感器、实时时钟、脉搏血氧、I2C、I2S、通用串口对端、Wi-Fi、BLE 手机与 BLE 外设），只产出数据，不做任何渲染；简单 I2C 传感器由描述文件驱动（devices/described/）
esp/ - ESP32 族的固件替身与主机侧行协议，把模拟器没有的外设接进同一个 McuPort
rp2040/ - RP2040（arduino-pico）的仿真构建变体与文字替身：外设由 rp2040js 真实承载，替身只补屏上文字
firmware/ - 家族无关的固件替身片段（屏上文字接管），由各家族替身包含

架构决策
- 分层单向：固件 ← 引擎 → McuPort → 设备模型 → 数据事件。设备不认识芯片，引擎不认识设备。
- 能力诚实：引擎声明能力（gpio-in/gpio-out/edges/timed-read/pulses/adc/i2c/spi/i2s/uart/wifi/ble），设备声明需求，缺口在固件启动前以 SIM_DEVICE_UNSUPPORTED 失败，绝不静默忽略设备；
  宿主选 unsupported='report' 时同样的结论逐设备进 unsupported[]（DEVICE_CAPABILITY_MISSING / DEVICE_DRIVER_BYPASSED / DEVICE_TAKEOVER_MISSING / ENGINE_NO_DEVICE_PORT），断言 ok:null + level 'unverifiable'；固件级阻断照旧抛错。
- 查得有多真：设备与断言带 level（device / library / interface / unverifiable）与 via（外设到达路径），来自端口声明与接管表，流程里没有芯片分支；设备定义可带上限，总线监视器（i2c-monitor、spi-monitor）只看接口，恒为 interface，用来给没有模型的元件兜底。
- timed-read：固件能读到位时序器件的结果。有 edges 的引擎走真实边沿；ESP32 族走主机逻辑读取，并由链接审计确认固件确实走接管入口。
- 链接审计：ESP 家族接电路时读 ELF 符号表（esp/link-audit.mjs），跑不下去的固件报 SIM_FIRMWARE_UNSUPPORTED，绕开替身的驱动报 SIM_DEVICE_UNSUPPORTED 或写入结果的 warnings；不接电路不运行。
- 引擎的外设来路可以不同：ESP 走固件替身，STM32 走 Renode 芯片模型加桥接（固件不用改），上面的 McuPort 和设备模型都一样。CMake 工程没有板卡定义，由 simulateCmake 按芯片名选系列。
- 只有逻辑没有画面：帧是可比较（sha256）可传输（base64）的数据，渲染归上层消费者。
- 屏上文字是 MCU 级的库事实：替身在图形库文字入口执行后上报（Adafruit GFX、U8g2 的接管在 firmware/iterb_text_hooks.h，ESP32 族与 RP2040 共用；TFT_eSPI 只在 ESP 替身），帧经各家族的通道（ESP UART0 行协议、RP2040 BKPT）到达 world/text-frames.mjs，world/text.mjs 按绘图面整理、按括号里的总线流量归属到屏，断言/探针用 text 目标（level library）；拿不到这类事实的引擎与固件如实 TEXT_UNOBSERVABLE。
- 射频事实分两层：ELF 链进了哪些射频用途（radio.linked，不接电路也有），替身上报的运行时凭据与驱动事件（radio.wifi，只在接电路时有）；虚拟局域网的时间服务器是网络的公共事实（缺省开启、时刻确定），TLS 不应答只记录；wifi-ap 声明 mqtt 时有一台虚拟 MQTT 3.1.1 broker（连接结局 mqtt，场景用 mqtt-publish 发布，state.mqtt 可断言）；没有模型的对端（未声明 broker 的 MQTT 等，首段不是 HTTP/TLS）记 connections outcome unanswered 后复位，UDP 记录带 answered，宿主统一从 connections/udp 读“对端没有模型”。
- 外部激励只能来自电路数据或运行中注入；摄像头没有注入帧时长度为 0，麦克风队列空时输出 0，虚拟局域网未声明的目标如实拒绝。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
