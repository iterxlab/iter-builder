# src/

> L2 | 父级: ../AGENTS.md

成员清单
index.mjs: 包入口（exports），重导出 api 全部能力、createContext、IterError/EXIT，供 IDE/agent/桌面端以库方式调用。
api.mjs: 能力门面，update/search/install/list/remove/boards/build/upload/dev/prepare/ports/monitor/prepareSimulation/simulationBuildPlan/simulate/simDevices/simPinObservations/simDescriptors/simDriverBypasses/simCapabilities/lib/doctor/gc/newSketch，CLI 与 Node API 共用；所有重型子模块（含 sim/*、build/*、device/*、store/*）按首次调用懒加载，非仿真路径零 sim 解析开销。
cli.mjs: 命令行外壳，parseArgs、信封输出（--json 时 stdout 只有一个 {ok,data|error}）、退出码（context/log 按需懒加载，--help 与 context:false 命令免加载 context/config/log 模块）。
commands.mjs: 命令注册表，每条命令 = 参数规格 + 调 api + 人读摘要；usage()；终端相关（stdout 回显、--events/--stdin、sim 的 --unsupported、--seed 文本转整数）只在这一层。
context.mjs: 运行上下文工厂 {env, cfg, log, quiet, verbose, fetch, node, hostPaths?}（onEvent → 结构化事件日志；宿主自带的 log 补成完整接口；fetch 与 node 由宿主注入），模块间只传 ctx；ITERB_HOME 的唯一解析点：Windows 非 ASCII 时 env.ITERB_HOME 换成 core/ascii-home 的 ASCII 执行目录，hostPaths 记映射，api 门面的 hosted() 把结果与错误还原成宿主路径。
doctor.mjs: 环境体检（Node、可写目录、系统 tar、索引、已装平台、Rosetta、镜像、复用根），逐项给 fix。
version.mjs: VERSION 常量，唯一来源 package.json。
runtime-info.mjs: runtimeInfo() 无参数公开身份合同（iterb.runtime/1）；包版本、API 版本与 bin/src/package.json 原始字节摘要分离（排除 .git/node_modules/AGENTS.md/CLAUDE.md，保证源码树与 npm 包摘要一致；目录遍历与文件读取并行化，按字典序喂入 SHA-256）；不建上下文、不安装、不联网，拒绝运行树内链接。

子模块
core/ - 错误、取消语义、网络重试/超时诊断、配置/目录、文件原语（含跨进程安装锁）、子进程、日志
store/ - 多源索引、宿主匹配、下载、解包、按需安装、库管理
arduino/ - 属性语义、平台文件、构建上下文、sketch 预处理、库模型
build/ - 配方执行、编译单元、依赖发现、core 与缓存、产物、编排入口
device/ - pluggable 协议、端口发现、烧录、串口监视
native/ - 外部工具的进程内实现（mergehex、esptool elf2image/merge-bin），逐字节一致
sim/ - 仿真调度 + engines/（avr8js、esp-emu、Espressif QEMU、rp2040js、Renode）

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
