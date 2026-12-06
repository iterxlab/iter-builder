# arduino/

> L2 | 父级: ../AGENTS.md

成员清单
properties.mjs: platform/boards 属性解析（单遍 indexOf 扫描免 split 临时行数组，支持可选 prefix 过滤）、宿主覆盖、菜单默认与选中、PropertyMap（嵌套占位符由内向外展开、未知键保留、subtree）、splitQuoted（单空格切词、同引号跨词成参、内部引号保留、空参数丢弃、未闭合抛 RECIPE_QUOTING）、recipeKeys（字典序）。
boards.json: 常用板卡短名表（uno、esp32-s3、pico、bluepill…约 50 块）→ FQBN，附平台约定 note；纯数据。
platform.mjs: 短名展开 expandBoard（未知名给候选）、FQBN 解析/格式化、平台文件加载（loadPlatformFiles 支持按 boardId 前缀过滤免建十万级 boards Map，*.local.txt 原地覆盖免复制数万条目）、单遍 O(N+M) 板卡列表 listBoards 与零全表扫描直出 listPlatformBoards（仅抽 .name/.hide/.menu.<m>.<o>）、loadPlatformUsbProps（仅抽 .vid./.pid./.upload_port. 行）与 USB VID/PID 识别 matchBoardsByUsb（vid.N 与 upload_port.N 两种写法）。
context.mjs: 构建上下文装配 resolveBoard（按 boardId 前缀加载 boards.txt 并与 resolveTools 并发、chooseMenus 单遍复用菜单表、平台 + 引用核心/变体 + 菜单 + 运行时属性 + 工具路径；build.fqbn 保留调用方原样 FQBN）、referencedTools（配方键引用、尚未解析的工具，不安装）、ensureReferencedTools（占位标记 → 经 store/install 的 ensureTools/locateAnyTools 受控并发只装被引用的工具，按确定性顺序回写属性）。
sketch.mjs: createSketch 脚手架、sketch 加载（realpath，与 Arduino 一致）、.ino 合并与原型生成（每个原型前 #line 指向定义处）、pruneSketchDir、stageSketch（返回 build/sketch 全部源文件，含钩子生成的）、sketchSourcesDigest（并发遍历、排序合流的目录树源文件 相对路径:内容 摘要，不认所在位置、跳过给定的构建目录；仿真产物 sources 与构建身份共用）。
libraries.mjs: 并发库扫描（withFileTypes 免冗余 stat、1.5 src/ 递归与旧式根目录 + utility/ 并发枚举）、架构兼容、头文件 → 库裁决（单候选快路径 + 单遍取极值 + 记忆化，名称吻合 > 架构专属 > 位置优先级）、库源文件与 include 目录；支持版本仓库给定的确切目录清单，dirName 保留库名而非版本号。

variant-pins.mjs: 板卡引脚名数据源；解析 variant 的 pins_arduino.h 及其本地头文件，丝印名到 GPIO 号的对应不写进引擎。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
