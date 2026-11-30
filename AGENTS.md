# iter-builder - 通用、轻量、开放的嵌入式编译/烧录/仿真工具链

Node.js ≥20.19.0 + 纯 ESM JavaScript（.mjs，零构建步骤）+ node:test；可选依赖 avr8js（AVR 仿真，钉死 0.21.1）、rp2040js（RP2040 仿真）

<directory>
.github/ - CI 工作流、Issue/PR 模板
bin/ - `iterb` 可执行入口（Node 版本门禁、代理重启）
src/ - 引擎与 CLI（7子目录: core/ 基础原语, store/ 索引与按需安装, arduino/ 平台语义, build/ 构建流水线, native/ 外部工具进程内实现, device/ 端口·烧录·监视·dev 循环, sim/ 仿真引擎与外设世界）
test/ - node:test 回归（单元 + e2e/ 三平台逐字节一致性）
scripts/ - 本机验收工具（verify-boards：常用板全量编译；verify-gate：按芯片家族的合并门槛；bench-s3：ESP32-S3 仿真验收测速，bench-e7：ESP32-C3 真实工程的仿真热点剖析，bench-esp：两棵树的 ESP 仿真速度与正确性对照，npm run bench:esp）
docs/ - 中文 README（README.zh-CN.md）、净室记录 CLEANROOM.md（开源前 GPL 来源审计结论与可疑单元的净室重写过程）、宿主合同 HOST_CONTRACT.md（桌面端 / agent 以库方式调用 iterb 的约定）
</directory>

<config>
.gitattributes - npm 载荷的文本固定 LF，Git 依赖安装在 core.autocrlf=true 的 Windows 上也保持 package-runtime/v1 字节身份。
package.json - npm 包 @iterx/builder：bin iterb、exports src/index.mjs、files 白名单（排除 AGENTS.md/CLAUDE.md）、engines node>=20.19.0、仓库 github.com/iterxlab/iter-builder
README.md - 英文主文档：定位、逐字节一致证据、架构、命令、API、仿真边界
LICENSE - Apache-2.0（只有 0.2.0 按 GPL-3.0-only 发布）
NOTICE - 版权（iterxlab）与第三方声明（Apache-2.0 §4d，含改编自 Antmicro Renode 的 STM32F1_I2C 声明）
THIRD_PARTY_NOTICES.md - 随包改编第三方源码（含 Antmicro MIT 许可全文）、可选依赖及运行时从上游下载组件的许可证与源码去处
CONTRIBUTING.md - 贡献规则：DCO 签名，禁止提交 GPL/专有来源代码
CODE_OF_CONDUCT.md - 开源社区行为准则
SECURITY.md - 漏洞报告渠道（GitHub Private Vulnerability Reporting + security@iterx.ai + https://www.iterx.ai/contact）
CHANGELOG.md - 版本变更
CLAUDE.md - 指向本文件
</config>

架构决策
- 引擎里没有芯片分支：全部芯片差异来自平台自带的 platform.txt / boards.txt 配方数据，按 Arduino Platform Specification 执行；新增板卡 = 新增索引 URL。
- 正确性锚点：与 arduino-cli 产物逐字节一致（AVR/ESP32/ESP8266/SAMD/SAM/Renesas/STM32 已核对），任何偏差都按“对齐规范语义”修，不做产物后处理。
- 按需与轻量：平台本体先装，工具以占位标记延迟解析，只安装被当前板卡配方实际引用的工具；归档校验展开后默认删除；已有 Arduino15 只读复用。
- 快：全局 core 缓存（规范化命令 + @参数文件内容为键）、全局目标文件与依赖发现缓存跨项目共用（键不含随项目而变的库目录列表 {includes}，条目记 include 解析事实：多导入不相干的库照样命中，遮蔽或补上被查找的头文件就不命中；两者与缺省位置的构建目录 cache/builds/<键> 合计按最近最少使用淘汰到 cacheLimit，缺省 2 GiB；构建与仿真运行期间占用的构建目录不淘汰）、推测并行的依赖发现（与串行等价；推测链按编译器 -H 的真实打开顺序给出）、sketch 提前编译（sketch 的 include 链一定下就与剩余的库发现并行编译 sketch；追加目录不变式证明串行时必然同样失败才立即报错，成功的目标文件由 sketch 阶段核对后采纳）、命令指纹 + .d 依赖的增量编译、链接戳（无改动跳过 link 之后整段）、esptool elf2image/merge-bin 进程内实现（逐字节一致，省掉每次约 2s 的 PyInstaller 解包；Windows 上按 argv[0] 接管，不改工具路径）、Windows 的 cmd /c 钩子由 cmd 子集解释器进程内执行（只认语义确定的 COPY/TYPE NUL/ECHO/IF EXIST 形态，其余交真 cmd）、gen_esp32part.exe 以程序+参数+输入摘要记忆结果。同一进程里并行的构建（设备版与仿真版）共用一个子进程并发上限（ITERB_JOBS / config.json 的 jobs，没给时构建开始按 min(核数, 空闲内存 / 800 MiB) 定，先到者定尺寸），同一编译单元（含发现期间的 sketch 提前编译）/发现预处理只跑一次、其余等它入缓存，结束时的缓存淘汰扫描也共用一次；登记身份含源文件内容，宿主给两份暂存 sketch 时 #line 路径不同，sketch 单元按规范各编一份（共用一份暂存 sketch 才能只编一次）。
- 数据分区：--data 把目录做成 LittleFS / SPIFFS 镜像（平台自带 mklittlefs / mkspiffs，分区来自本次分区表或 boards.txt），随固件烧录、进模拟 Flash；FAT 不支持。
- 开发循环：iterb dev 保存即编译 → 烧录 + 串口 / 仿真；sim 支持 --until / --expect（CI 断言）/ --gdb（QEMU、Renode、rp2040js 远程调试）；
  iterb debug 真板调试按平台 debug.* 数据驱动 OpenOCD + gdb（与 arduino-cli debug -I 一致）。
- 机器可读：--json 时 stdout 一个信封、stderr 是 NDJSON 进度事件；Node API createContext({onEvent})。长任务另有结构化进度：构建的 phase（阶段）/ units（编译单元计数，节流 500 ms、阶段末必发）带 variant 区分并行的设备版与仿真版，仿真运行中约每秒一个 simtime（HOST_CONTRACT §2.1）。
- 宿主身份：runtimeInfo()/iterb runtime-info --json 无上下文、无安装/构建/联网；区分包版本、API v1 与 package-runtime/v1 摘要。simCapabilities 用 iterb.sim-capabilities/1 声明生命周期，当前独立 reset 不支持，仅 AVR EEPROM 跨电源循环保留。
- 仿真可复现：ESP32 族接电路时固件的硬件随机数（esp_random / esp_fill_random）由替身换成只由运行种子决定的序列（simulate 的 seed / iterb sim --seed，不给为固定默认值，每次启动按启动序号派生），
  同一固件、电路、刺激与种子在 esp-emu 上串口逐字节相同；QEMU 只有序列可复现（时序随墙钟）。结果的 random 与 simCapabilities 的 random 如实说明种子是否生效，不带替身的运行与其余引擎不声明。
- Windows 非 ASCII 的 ITERB_HOME：GNU 工具链按 ANSI 代码页读命令行，iterb 在 createContext 里自己换成全 ASCII 执行目录（真实路径或按真实路径摘要固定的共享 junction，跨调用跨进程恒定，缓存键因此稳定），api 门面把结果、错误、日志还原成宿主路径；宿主不必自建 alias（HOST_CONTRACT §2）。
- 零原生依赖：串口发现/监视复用官方 serial-discovery / serial-monitor（pluggable 协议），1200bps 复位用系统 stty / PowerShell。
- 外设世界：--circuit 用数据接线（设备、定时刺激、状态断言、只读探针、MCU 引脚观测），固件经 McuPort 驱动纯逻辑设备模型，产出 --events 数据流与最终状态；iterb 只出数据，画面归上层。
  2026-11-20：固件自己开热点（softAP）的项目可用虚拟手机 wifi-client 验证网页控制：关联与握手由 esp-emu 内建客户端对固件认证者完成，地址由固件 DHCP 给，数据帧暂经替身接在驱动与 esp_netif 之间（esp-emu WASM 不给客户端链路的帧，FIXME 见 src/sim/esp/firmware/AGENTS.md，HOST_CONTRACT §16.4）。
- 取消贯穿：宿主的 signal 从 build/upload/prepare/simulate 挂到 ctx，按需安装的下载、解包、等锁都能停下（ABORTED）；安装锁记持有者，死进程的锁即刻回收，活进程持有超时报 STORE_LOCK_BUSY。
- 诚实失败：IterError 稳定错误码 + fix；--json 时 stdout 只有一个信封；不支持的仿真返回 SIM_UNSUPPORTED，引擎接不了的设备返回 SIM_DEVICE_UNSUPPORTED，ESP 固件链进跑不下去的东西返回 SIM_FIRMWARE_UNSUPPORTED；
  宿主可选 unsupported='report'：接不了的设备逐设备列进结果，相关断言 ok:null（level 'unverifiable'），固件级阻断照旧失败。
- 依赖方向：core ← store ← arduino ← native ← build ← device/sim ← api ← cli/index。

分支与安装约定
- 远端 `origin` 指向 `https://github.com/iterxlab/iter-builder.git`；双分支约定：`main` 为稳定/生产分支，`dev` 为日常开发分支，日常改动先在 `dev` 开发与验证，确认稳定后再合并到 `main`。
- 直接从 GitHub 安装：`npm i -g github:iterxlab/iter-builder#main`（生产稳定版）或 `npm i -g github:iterxlab/iter-builder#dev`（开发版）。

开发
全部在本机跑，不用云端 CI：npm test（单元，含 esptool 黄金哈希与外设世界）· npm run test:e2e（联网，UNO 逐字节一致 + 仿真）· npm run test:e2e:data（联网，ESP32/ESP8266 数据镜像、仿真读回）· npm run test:sim（联网，真实固件驱动外设世界）· npm run verify:boards（常用板全量编译）· npm run bench:esp -- --base <ref|path> --new <ref|path>（引擎 / 替身改动的 ESP 仿真速度对照，见 scripts/bench-esp/README.md）· npm run verify:gate（合并门槛：AVR / ESP32-S3 / ESP32-C3 / 经典 ESP32 各一条真实固件仿真端到端用例；改动仿真、替身、构建配方后合并 dev 前必须跑通）· npm pack --dry-run 核对发布内容。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
