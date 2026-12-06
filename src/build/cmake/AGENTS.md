# cmake/

> L2 | 父级: ../AGENTS.md

成员清单
index.mjs: CMake 工程入口；识别工程、读 CubeMX 的 .ioc 取芯片、受管的 GCC/CMake/Ninja、并行工具链文件探测与并行 objcopy/size/sha256 产物清单。
assets.json: CMake、Ninja 官方发布的固定版本、每个宿主的文件名与 sha256。

架构决策
- 工程自己的 CMakeLists 和工具链文件说了算，iterb 不解释工程结构。
- 构建目录在 ITERB_HOME 的缓存里，不写源码树；Arduino sketch（根目录有 .ino）永远走 Arduino 配方。
- 目前只支持 arm-none-eabi 工具链。
- 入口在 api 门面：build/simulate 先判断工程类型，CMake 工程给 -b 报用法错误，不静默忽略。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
