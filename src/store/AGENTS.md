# store/

> L2 | 父级: ../AGENTS.md

成员清单
indexes.mjs: 多源 package_index.json 拉取（并发、单源失败不拖垮；每候选源对瞬时网络/超时/408/429/5xx 最多 3 次带可取消退避重试，内部超时格式化为 timed out；配了 ITERB_MIRRORS 先取团队镜像里的同名快照，再回上游）与并发本地索引缓存读取 readCatalog、按 packager 合并去重、坏字段容错、版本比较、平台/工具/板卡查询；findInCatalog 查不到且有索引从未取到时只补取缺的那几份一次（每个 ctx 一次，并发调用合并同一加载/补取），仍缺报 INDEX_UNAVAILABLE 并列出失败源。
hosts.mjs: package_index host 三元组 → 当前宿主，带有序回退（arm64 Mac → x86_64、Win x64 → i686、any/*）；i386-apple-darwin 保留为回退（生态里多为 64 位 Intel 包），真 32 位程序运行时报 HOST_UNSUPPORTED。
download.mjs: 按校验和内容寻址落盘，Range 断点续传，整文件下载落盘同时流式计算哈希校验（省掉二次全量读盘；断点续传与 416 仍走 hashFile 复验），校验通过才 rename 提升，已存在即复用；SHA-256/SHA-1/MD5；单源重试覆盖网络错误、内部超时及 HTTP 408/429/5xx（带可取消短退避，内部超时格式化为 timed out）；ctx.signal 与 30 分钟超时合并，取消即删 .part、释放锁、抛 ABORTED（不换源不重试）；.part 按校验和归属，网络失败保留、换源或下次调用接着续，校验不符才作废；exportMirror 导出 sha256 归档树 + indexes/ 索引快照 + manifest.json（路径、sha256、字节数）。
extract.mjs: 零依赖 tar（ustar/pax/GNU 长名，跳过 ./ 根条目）+ gzip/zstd（含裸 .zst）、zip（含 zip64、空文件）流式解包；bz2/xz 交系统 tar；路径与链接不准逃逸；单根目录剥离；Windows 无权限时符号链接退化为复制；暂存目录 stagingPath(dest)，signal 取消时逐条目停下。
install.mjs: 平台本体安装/复用（ITERB_HOME → Arduino15 只读），工具按需 ensureTool，无依赖多工具受控并发 ensureTools / locateAnyTools（默认并发度 TOOL_CONCURRENCY=4，同批去重，保留锁与按 fileName 隔离的进度输出），listInstalledPlatforms / dependedTools / locateAnyTool / pendingToolArchives / removePlatform 均并发扫描与元数据读取，iterb.json / installed.json 元数据支撑离线解析，展开后默认删归档；等锁、下载、解包都接 ctx.signal；pendingPlatformArchive / pendingToolArchives 列出将要下载的归档（下载清单）。Windows 已安装平台/工具在 realpath 全 ASCII 时向调用方返回真实目录，非 ASCII 或无法解析时保留原路径；安装位置、锁、缓存与复用归属仍按逻辑根。
gc.mjs: 空间回收（受控并发扫描 sizeOfDir/keyDirs/buildDirs/staleStaging/staleEvictions）：清构建目录（正被占用的除外）与已不存在进程留下的解包残留（正在解包的不动）、淘汰残留 .evict-* 与占用标记，缺省另按 trimCaches 把 cache/objects + cache/discovery + cache/builds 的构建目录合计淘汰到 cfg.cacheLimit（键目录为单位、修改时间 = 最近使用、USE_GRACE_MS 内用过的不动、先改名再核对，Windows 正被打开的跳过；构建目录唯一的锁是 <键>.lock（buildDirLock：构建整次持有，淘汰与 gc 不等待地拿、拿不到跳过），仿真运行经 useBuildDir 在同一把锁下登记 .use-<键>-<pid>-* 占用标记，构建中与占用中的多久都不动，gc 收走目录已不在且持有者已退出的锁；build 编译了单元后也调用，带 writtenBy：同一进程里并行构建正在做、且在本构建缓存写入结束之后才开始扫描的淘汰直接共用，不再各扫一遍），--all 再清全局 core 缓存、目标文件缓存、发现缓存与下载缓存；scope: 'build'（--build）只清编译缓存——全部未占用的构建目录（持锁不等待、占用中跳过）与 objects/discovery 键目录（先改名再核对），不看上限与最近使用，不碰 downloads/packages/libraries、被取代的工具与 core 缓存（core 读者不 touch、逐文件复制，中途改名会让构建失败），与进行中的安装和编译可并行；已装平台与库不动；被取代的工具版本（平台依赖同名工具却没有依赖该版本）一并回收，仿真引擎等无依赖工具不动。
libraries.mjs: Arduino 官方 library_index（5 MB gzip，流式进度读取 + 45 s 空闲超时 / 5 分钟硬上限 + 3 次可取消退避重试 + 同 ctx 并发去重，精简缓存；配了 ITERB_MIRRORS 先取团队镜像快照并记录失败源；全部失败结构化报 INDEX_UNAVAILABLE，取消报 ABORTED）搜索/安装（含依赖闭包；给定有效 archive 与精确版本时跳过库索引直接校验下载）/列表，落在 ITERB_HOME/libraries/<名称>/<规范版本>，发布后不可变；旧平铺安装离线迁移，storeLibraries 并发扫描且复单次根目录列举免 O(N) 重复 readdir。parseLibraryPins/storeView 提供精确锁视图（空锁隐藏全局库），安装等待独立取消。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
