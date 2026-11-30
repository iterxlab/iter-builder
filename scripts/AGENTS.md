# scripts/

> L2 | 父级: ../AGENTS.md

成员清单
verify-boards.mjs: 本机验收工具；按平台分组把 src/arduino/boards.json 里的常用板逐个编译，--clean 每组测完删包（磁盘紧张也能跑全量），--sim 改为编译 + 仿真（boards.json 的 sim 字段给出验证串口，≥2 行输出才算通过），--json 机器可读；不随 npm 包发布。
bench-e7/: 仿真引擎热点剖析（E7）；bench.mjs 用 4 个真实 ESP32-C3 工程（盆栽、手环、时钟、贪吃蛇，fixtures.mjs 给电路与桌面端形状的场景，另有不在缺省集合里的 60 s 断电 clockPower）无头 simulate 5 s，记墙钟与宿主 CPU、结果逐项摘要，
  --ref 与旧结果逐项比对（--impl 换运行实现、--builder 固定构建实现，两边跑同一份固件字节）；idle.mjs 给 run_batch 套计时，按批后 PC 把醒着的批分成空闲 / 执行；profile.mjs 汇总 node --cpu-prof 的自身与包含时间。不进 npm test。
bench-esp/: 两棵 iterb 树的 ESP 仿真速度对照（一次调用，引擎 / 替身改动之后用它比，不再手写脚本）；compare.mjs --base <ref|path> --new <ref|path>：ref 建临时工作树，每棵树独立 cache（共享 packages 等经 junction），
  持 <tmpdir>/bench.lock 串行、空闲内存 < 3 GB 拒绝开跑，每树构建一次后交错跑 N 轮（缺省 C3 五个 + S3 两个样本、5 s 虚拟、3 轮），出 markdown 表（中位数、加速比、串口 / 事件 / 断言是否相同、越过主机截止次数）与 JSON，
  正确性有未放行的差异退出码 1；--profile 加 PC 采样剖析。side.mjs 单边执行器，lib.mjs 判定与排版（test/bench-esp.test.mjs）。也是 npm run bench:esp。README.md 是用法；npm test 只跑判定层单元测试，不跑仿真。
e2e.mjs: 端到端测试入口（test:e2e、test:e2e:data、test:sim）；在子进程环境里设 ITERB_E2E=1 后跑 node --test 并透传参数与退出码，Windows 的 cmd.exe 下 npm run 同样能跑（以前脚本行首的 POSIX 赋值在 cmd 里报错）。
verify-gate.mjs: 合并门槛；按芯片家族各跑一条“编固件（ESP 带替身）+ 接电路仿真 + 断言”的端到端用例，任一失败退出码非 0；改动仿真、替身、构建配方后合并 dev 之前必须跑通。
bench-s3/: 桌面端“一次仿真验证”的流程基准；bench.mjs 用 fixtures/ 下 4 个 ESP32-S3 样本（设备编译 1 次 + 自由观测 + 每个脉冲按/不按对照），每个（样本 × 步骤）一行 NDJSON（墙钟、构建次数、结果摘要 sha256）。
descriptor-pipeline/: I2C/SPI 寄存器传感器逐芯片写描述文件的流水线：README 清单（选型、数据手册、描述文件、真实库固件、单元测试），ledger.json 账本，check.mjs 审计（npm test 里调用）与桌面对照行，firmware.mjs 按内存门槛与跨进程锁一次跑一个固件用例。
model-matrix/: 外设模型 × 常用 Arduino 库 × 三块板（UNO / ESP32-C3 / ESP32-S3）真实固件矩阵；cases/ 每模型一个用例（选库依据、钉死版本闭包、电路、注入值、期望与断言），sketches/ 草图（common/mm_pins.h 按板选脚），
  run.mjs 串行批量跑（每组合独立进程、开跑前查可用内存、结果 JSONL 可续跑），run-one.mjs 单组合，report.mjs 出 REPORT.md（编译失败 / 读不到 / unmodeled / 通过分类与根因线索，notes/ 是人工复核的根因判断）。不进 npm test。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
