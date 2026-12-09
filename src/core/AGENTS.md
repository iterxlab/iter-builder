# core/

> L2 | 父级: ../AGENTS.md

成员清单
errors.mjs: IterError(code, message, {fix, exit, details}) 与 EXIT 退出码表（0 成功/1 业务/2 用法/3 环境/4 校验），全局唯一错误语义。
abort.mjs: 取消语义：withSignal 把调用级 signal 挂到 ctx（build/upload/prepare/simulate 入口），下载、解包、等锁都从 ctx.signal 取；取消一律 ABORTED（details.reason），anySignal 合并取消与超时。
net.mjs: 网络重试与超时诊断原语：isRetryableHttpStatus（408/429/5xx）、retryBaseMs（ITERB_RETRY_BASE_MS，缺省 250 ms）、sleepAbortable（可取消短退避）、formatFetchError（调用方未取消时把内部超时 / Electron ABORT_ERR 翻译为 timed out，绝不裸透传）、createStallController + readResponseBytes（空闲超时与硬上限下的流式进度读取）。
ascii-home.mjs: Windows 非 ASCII ITERB_HOME 的执行目录（resolveHome：ASCII 原样 / 真实路径 ASCII 用真实路径 / 否则 TEMP（长或 8.3 短路径）→ PUBLIC 下按真实路径摘要固定的共享 junction ix-fw-<摘要>\runtime，先复用已发布的、锁内原子发布、ACL 只给当前用户、冲突报 HOME_ALIAS_CONFLICT 不删除）与宿主路径映射（hostPathMap 写时复制地换结果/请求/错误，hostLogger 换日志）；与 IterxAI 桌面端旧 alias 同名同址。
config.mjs: ITERB_HOME 目录布局（packages/ 与 Arduino data 同构）、DEFAULT_INDEXES（23 个板卡索引）、loadConfig（cacheLimit：目标文件 + 发现缓存 + cache/builds 构建目录合计，ITERB_CACHE_LIMIT / config.json，缺省 DEFAULT_CACHE_LIMIT = 2 GiB，parseSize 认字节数与 K/M/G）、Arduino15 与 sketchbook 复用根。
fsx.mjs: 原子写（同目录临时文件 + rename 重试）、sha256、并发且按字典序保序的确定性目录遍历 walkFiles、跨进程 mkdir 锁（记持有者 pid/主机；持有进程消失即回收并清它的 <X>.extract-<pid> 暂存，回收经 .reclaim 互斥重读持有者；活进程持有超时报 STORE_LOCK_BUSY；等锁可取消）、stagingPath、processAlive、touch（修改时间置为现在；不存在或正被占用返回 false，全局缓存的最近使用标记）。
mirror.mjs: 下载源选择：ITERB_MIRRORS（组织自建、按 sha256 寻址）→ 国内规则（Espressif GitHub → dl.espressif.cn；时区/语言在大陆自动启用）→ 官方源；字节仍按索引校验和验证。索引快照候选：团队镜像 indexes/<缓存名> → 上游。
jobs.mjs: 进程级并发原语：buildJobs / defaultJobs 定缺省并发数（显式 ITERB_JOBS / config.json 优先，否则构建开始时 min(核数, ⌊os.freemem() / COMPILER_PEAK_BYTES⌋)，至少 1；800 MiB 来自 2026-11-25 两份真实 ESP32 构建逐单元实测的 cc1plus 峰值 701 MB 加余量）；jobLimit 计数信号量（排队可取消、重复归还无效）、processJobLimit 进程唯一的子进程上限（尺寸取第一次调用的 jobs，之后不同的 jobs 被忽略）、createInflight + dedupe 同键工作只让一个领头者做（跟随者等它结束后重查缓存，查不到就重新认领；跟随者自己的取消立即生效，领头者的失败/取消不外传；等待时不持有槽）。
proc.mjs: 唯一子进程入口 run()（binary 选项返回原始字节，供按 ANSI 代码页输出路径的旧 GCC），不经 shell，超时/中止杀整棵进程树（POSIX 进程组、Windows taskkill /T；run 内部异步发出不卡事件循环，导出的 killTree 同步、杀完即可清理目录）。
log.mjs: 只写 stderr 的输出通道：人读（step/verbose/单行进度/下载清单汇总；phase/units/simtime 在 TTY 上是单行状态）或 eventLogger 结构化事件（--json 时 NDJSON；plan 事件是将要下载的归档与总字节数；phase/units/simtime 的形状写在 eventLogger 前），stdout 永远留给结果；LOGGER_METHODS 是完整接口，completeLogger 把宿主自带的残缺日志对象补成完整接口（缺的方法是空操作）。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
