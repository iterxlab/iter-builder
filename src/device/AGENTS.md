# device/

> L2 | 父级: ../AGENTS.md

upload/debug 的内部构建透传 lockedLibraries 与 lockedLibraryArchives，与直接 build 使用同一项目精确库视图。

成员清单
pluggable.mjs: Arduino pluggable 协议客户端（stdin/stdout JSON 流切分、call/next/close），builtinToolDep 选定 builtin 工具版本（已装最新，否则索引最新）、ensureBuiltinTool 按需安装。
discovery.mjs: serial-discovery START_SYNC 快照（add/remove 事件，静默 400ms 视为完整）、并发 loadPlatformUsbProps 仅抽 USB VID/PID 属性并识别板卡、1200bps 复位后等待新端口。
upload.mjs: 烧录编排（--virtual：同一配方烧进虚拟芯片，比对 + avr8js 运行读回 Flash；signal 中止；prepareUpload 预装上传与串口工具，离线可烧（build:true 连同编译配方工具，离线可编译；开装前经 log.plan 报下载清单）；data：固件之后用同一条上传配方把文件系统镜像写到分区偏移，dataOnly 只写镜像）：按需构建 → 上传工具（upload.tool.serial/default/引用别家平台）→ tools.<tool>.* 合并 → 1200bps 复位 → upload.pattern；无端口时按 USB 唯一匹配自动选择。
virtual.mjs: 虚拟目标芯片：TCP 上实现 STK500v1（optiboot：UNO/Nano）与 STK500v2（wiring：Mega）bootloader 协议，真实 avrdude 经 -Pnet: 走完整条上传配方；compareFlash 逐字节比对。
monitor.mjs: serial-monitor 经本机 TCP 回传，有界读取（--until 按行正则 / --timeout / 外部 signal）、onData 回调与交互转发；parseDuration。
debug.mjs: 真板调试，按平台 debug.*（+ additional_config 芯片段）解析 OpenOCD / gdb / elf / SVD（同 arduino-cli debug -I），会话 = 编译 → OpenOCD 作 GDB 服务器 → 打印 gdb 命令；无探针时 DEBUG_PROBE_NOT_FOUND。
dev.mjs: 开发循环 devLoop：监视 sketch（防抖 200ms），每次保存 → 增量编译 → 烧录 + 串口（-p）/ 仿真（--sim）/ 虚拟烧录，进行中的一轮经 signal 中止，Ctrl+C 退出。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
