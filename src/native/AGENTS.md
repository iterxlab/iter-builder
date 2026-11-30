# native/

> L2 | 父级: ../AGENTS.md

外部工具的进程内实现：只覆盖“格式公开、语义确定”的工具，产物与原工具逐字节一致；参数超出覆盖范围时交还原工具，不猜。
许可：本目录全部为 Apache-2.0 原创实现，来源记录见 PROVENANCE.md。

成员清单
index.mjs: 接入面，builtin(cmd) 处理配方直接调用的 mergehex，以及 Windows 构建里被标记的真 esptool（argv[0] 识别）、cmd /c 钩子、gen_esp32part 记忆（返回 true / false / 成功后回调）；useNativeTools(ctx, props) 构建时 POSIX 把 tools.esptool_py 换成替身脚本，Windows 写 iterb.native.{esptool,cmd,memo} 标记（ITERB_NATIVE_ESPTOOL / _CMD / _MEMO=0 分别关闭）。
cmd-shell.mjs: cmd.exe 子集解释器：按 libuv 规则拼回命令行再解析；只认 IF [NOT] EXIST（含括号块与 ELSE）、&& 链、COPY [/Y]（单文件、无提问）、TYPE NUL >、ECHO … >/>>（原文含重定向两侧空白 + CRLF）与被标记的 esptool；条件在规划时求值且必须先于任何动作，不走的分支只做语法检查；不认识的字符/命令/开关/文件状态整条交还真 cmd，第一个动作失败也交还。
partitions-memo.mjs: gen_esp32part.exe（PyInstaller 单文件）结果记忆：键 = 程序字节 + 标志（只认 -q）+ 输入字节的摘要；输入含 $ 或 %（会被环境变量展开）不记忆；未命中由真工具产出后记下。
esptool-shim.mjs: esptool 替身入口（node esptool-shim.mjs <真 esptool> 参数…），parseEsptool 只认配方的 elf2image / merge-bin（keep）形态，其余参数或任何失败都交还真工具并透传退出码；ITERB_NATIVE_ESPTOOL=0 强制真工具。
esp-image.mjs: ESP 镜像生成，elf2image（ELF32 节 → 4 字节补齐合并 → 64 KB 页布局：RAM 段整段/切片填空隙、余量补地址 0 零段 → 24 字节头 + 0xEF 异或校验和 + SHA256，.flash.appdesc 时写 ELF sha256 到 0xB0）与 mergeBin（从 0 起铺开，0xFF 填充）。
esp-chips.mjs: 芯片数据表，chipId、映射地址区间、各芯片 flash 频率编码，FLASH_MODES / FLASH_SIZES。
PROVENANCE.md: 净室来源记录，查阅过的 ESP-IDF 文件与许可、未接触 esptool 源码/文档的声明、每条行为对应的黑盒实验。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
