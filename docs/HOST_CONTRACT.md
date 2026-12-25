# 宿主合同：桌面端 / agent 以库方式调用 iterb（API v1）

本文写给把 `@iterx/builder` 当库用的宿主（IterxAI 桌面端、agent、IDE 插件）。CLI 的用法见 README。
字段名与取值是稳定合同；新增字段只增不改。所有函数都在包入口 `import … from '@iterx/builder'`。

## 目录外设的行为范围

宿主按选款和接线决定是否实例化。输入和可观察量以 `simDevices()` 为准。
同一个输出名要保留原义。延时继电器的倒计时状态为 `delayPending`，事件的 `timing` 仍表示时钟模式。

- `hu-servo` 接收单线位置指令并回读。普通 PWM 不会驱动它。`servo-tester` 从已知周期产生脉冲。
- `manual-dc-driver` 和 `manual-dc-reverser` 驱动直流电机模型。参考转速不提供实物校准。
- `contact-relay`、`limit-relay`、`key-latch-relay`、`power-timer-relay` 和 `serial-contact-bank` 输出逻辑触点状态。串行命令从解码后起算。
- `i80`、`sh1107`、`sh1107-spi` 发布帧。`tm1638`、`hc164-display`、`parallel-segment` 按各自总线和接线输出段码。
- `ascii-probe` 和 `ydlidar` 返回选定协议的数据。`rs485` 的 `module-logic` 只表示已核方向的模块，不声明芯片型号或额定速率。
- `panel-voltmeter` 读取已知电平或电源轨。`audio-line` 表示线路和静音控制。二者都不估算输出功率。

## 1. 宿主边界

iterb 只出数据，不碰宿主进程：

- 不注册 `SIGINT`、不写 stdout、不读 stdin。结束一次长任务靠宿主传入的 `AbortSignal`；串口输出、设备事件都经回调交给宿主。
- 不做“产品是否通过”的判定。iterb 给出每条断言的 `ok`（`true` / `false` / `null`）与 `level`，“通过 / 失败 / 无法验证”由宿主决定。
- 不认识元件库商品名。宿主把项目网表翻译成电路描述（设备类型见 `simDevices()` / `iterb sim-devices`）。

### 实现身份：`await runtimeInfo()`

无参数，无须 `createContext`，不读用户配置、不安装 SDK、不构建、不联网。CLI 等价入口为 `iterb runtime-info --json`，仍返回 `{ok:true,data:...}` 信封。

```js
{
  schema: 'iterb.runtime/1', apiVersion: 1,
  package: { name: '@iterx/builder', version: '0.3.0' },
  implementation: { algorithm: 'sha256', scope: 'package-runtime/v1', digest: '<64位小写十六进制>' },
  features: ['build.lockedLibraries', 'home.windowsAscii', 'simulation.artifact', 'simulation.bus-gates', 'simulation.capabilities.v1', 'simulation.deepSleep', 'simulation.device-description.v1', 'simulation.lightSleep', 'simulation.restarts', 'simulation.seed', 'signal.abort']
}
```

包版本标识发布版本，`apiVersion` 标识公共合同，`implementation.digest` 标识实际运行树；同包版本的本地补丁会得到不同摘要。宿主应检查 schema/API 主版本及所需 features，再执行操作，不能只凭 npm 版本判断能力。

`package-runtime/v1` 收集 `package.json` 和 `bin/`、`src/` 下全部普通文件（包括随包元数据），排除名为 `.git`、`node_modules`、`AGENTS.md`、`CLAUDE.md` 的条目；按正斜杠相对路径的字典序排列，逐项向 SHA256 输入 UTF-8 路径、NUL、文件原始字节、NUL。安装位置、根目录缓存及 SDK 不参与；相同运行树的源码检出与安装包结果相同。运行树内链接、junction 和特殊文件拒绝为 `RUNTIME_IDENTITY_UNSUPPORTED`，不跟随也不静默漏算；读取失败或非法包元数据为 `RUNTIME_IDENTITY_READ_FAILED`。调用时重新读取，宿主不要在计算期间改写包内容。该摘要不包含可选依赖、外部 SDK 或模拟器二进制，也不是产物指纹或安全签名。

### 仿真能力与生命周期

`simCapabilities(ctx, {fqbn, platformVersion?, signal?})` 返回 `schema:'iterb.sim-capabilities/1'`，保留原有 `fqbn/mcu/engine/reason/clock/circuit/capabilities/deviceTypes/eeprom` 字段，并新增：

```js
lifecycle: {
  reset: { supported: false, reason: '...' },
  powerCycle: { supported: true, preservesStorage: true },
  devicePower: { supported: true },
  storage: {
    eeprom: { size: 1024, preset: true, preservedOnPowerCycle: true },
    flash: { preservedOnPowerCycle: false, reason: '...' }
  }
}
```

ESP32 族另有三项（AVR 等其余引擎为 `supported: false` / `reported: false` + `reason`）：

```js
// esp-emu（ESP32-C3/C5/C6/H2/P4/S3），接电路时
deepSleep: {
  supported: true, requires: 'circuit', level: 'library', via: 'hal-shim', fastForward: true,
  timerWakeup: true, gpioWakeup: true,
  wakeSources: ['timer', 'ext0', 'ext1'],     // 按事实判定、可快进的唤醒源（随芯片：C3 ['timer','gpio']，S3 ['timer','ext0','ext1']）
  inertSources: ['touch'],                    // 这个世界里不可能触发的（没有能改变触摸电容的设备）
  unmodelledSources: ['ulp'],                 // 无法建模：固件配了它，运行停在入睡时刻（§18）
  rtcMemoryPreserved: true, wakeCause: true, pinHold: true,
  mitigation: '...'                           // 上游缺口的临时缓解说明（§18.4）
},
lightSleep: {                                 // C3（esp-emu 1.2.0 原生浅睡，§18.5）
  supported: true, requires: 'circuit', level: 'library', via: 'hal-shim', native: true, fastForward: true,
  wakeSources: ['timer'],                     // 模拟器建模的浅睡唤醒源
  unmodelledSources: ['gpio', 'uart', 'wifi', 'bt'],   // 固件配了其中任何一个，运行停在入睡时刻
  waveformsInSleep: false,                    // 主机合成的 LEDC / RMT 波形还在跑时同样停下
  ramPreserved: true, timeContinuous: true, stoppedBy: 'light-sleep-unsupported', reason: '...'
},
// S3 / C5 / C6 / H2 / P4：lightSleep {supported: false, fastForward: false, requires: 'circuit', stoppedBy: 'light-sleep-unsupported', reason: 实测的不返回方式}
firmwareRestart: { reported: true, panics: true, requires: 'circuit', level: 'library', via: 'hal-shim' }
// 经典 ESP32（QEMU）：deepSleep / lightSleep {supported: false, reason: 墙钟、不快进、浅睡不记录}；firmwareRestart {reported: false, panics: true, reason: QEMU 进程内重启看不到}
```

以上是 AVR 的例子（`deepSleep` 等三项之前的部分）。`reset` 指调用方可执行的独立 reset 动作，当前公共刺激没有该动作；不代表固件内部无法自行重启。`powerCycle` 对应公共整体断电/上电刺激，`devicePower` 对应设备供电刺激，两者仅在本板型有设备端口时 supported；不支持时带 reason。`powerCycle.preservesStorage` 对 AVR EEPROM 和接电路的 ESP32 族 Flash（经典 ESP32/QEMU、esp-emu 的 C3/S3 等）为 true，其余为 false；`storage.eeprom` 无模型时为 null，`preset` 表示接受 EEPROM 初始内容。经典 ESP32 的 `storage.flash.preservedOnPowerCycle` 指同一次运行中已提交的 Flash 写入：关电后先停止固件并等待主机完成已提交的写入，再用同一临时镜像冷启动。QEMU 的公开断电事件在 QMP 确认来宾 CPU 已停止时发布，记录当时的墙钟；随后仅排空已交给主机的写入。紧接的上电等待旧进程关闭；新进程在暂停态就绪后，先开启设备供电并发布上电，再启动来宾 CPU。该镜像在运行结束后删除；独立运行均从 `firmware.image` 标识的初始镜像开始，不改写构建产物。接电路的 esp-emu（C3/S3 等）语义相同：断电在两批指令之间发生，先取模拟器当时的整片 Flash（esp-emu 1.0.0 的 `flash_state()`，固件已提交的写入都在里面）再释放实例，再上电用这份内容冷启动；它只属于这次运行，不写回构建产物。软件重启不是公共掉电操作。

时钟仍与运行结果的 `clock` 同源。能力来自板型/引擎声明，不表示任意固件必定可运行；实际固件还需链接审计和运行结果。宿主应消费生命周期字段，不复制引擎名称规则。

同一结果还带 `random`：运行种子（`simulate` 的 `seed`）在这块板上是否生效、随机数序列与时序各自是否可复现，见 §17。

## 2. 上下文：`createContext`

```js
const ctx = await createContext({
  env: { ...process.env, ITERB_HOME: '<数据目录>/runtime/iterb', ITERB_REUSE_ARDUINO: '0' },
  onEvent: (e) => send('progress', e),   // 结构化进度：{t, type: 'step'|'info'|'progress'|'verbose'|'plan'|'phase'|'units'|'discovery'|'simtime', ...}（phase/units/discovery/simtime 见 §2.1）
  fetch: net.fetch,                       // 全部下载与索引请求都走它（Electron 的 net.fetch 走系统代理）；缺省为全局 fetch
  node: { execPath: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }, // 构建配方里 esptool 替身脚本用它运行
});
```

- 给了 `onEvent` 就不再输出任何人读日志；`quiet: true` 则什么都不输出。
- 仿真引擎自己的诊断日志（esp-emu 1.2.0 起模拟器会写日志：加载 ROM / ELF、深睡进出、外设警告等）是运行日志：一行一条 `verbose`（`message` 以 `esp-emu: ` 开头；模拟器 error 级的消息走 `info`），只在 `verbose` 时出现，从不写进 stdout——`--json` 时 stdout 仍只有一个信封。
- 同一个 `ctx` 可以被多个调用复用；它不持有进程级状态。
- Windows 上，已安装平台和工具的真实目录全是 ASCII 时，配方与缓存身份使用该真实目录，避免经过长目录联接反复访问 SDK；真实目录含非 ASCII 或无法解析时保留宿主提供的逻辑路径。安装目标、锁和实例的 `ITERB_HOME/cache` 不变。平台源文件和 SDK 头文件中的 `__FILE__`、调试信息会反映所选目录，因此不能假定旧别名构建与真实路径构建逐字节相同；对照 Arduino 构建时须使用相同工具链路径。路径变化使相关编译缓存及设备构建身份失效，不把旧路径产物当成新路径产物复用。
- **Windows 非 ASCII 的 `ITERB_HOME` 由 iterb 自己处理，宿主不再需要自建 ASCII alias。** ESP32 等 GNU 工具链（`ld.exe` 按 ANSI 代码页读命令行）打不开含中文等非 ASCII 字符的绝对路径（典型表现：`cannot find -lspi_flash`，路径显示为乱码）。`createContext` 是 `ITERB_HOME` 的唯一解析点：
  - 宿主给的 `ITERB_HOME`（缺省 `~/.iterb`）本身全是 ASCII，或不是 Windows：什么都不做，`ctx.env` 就是传入的 `env`。旧宿主自己传进来的 ASCII alias 因此照常工作（幂等）。
  - 含非 ASCII、但真实路径（`realpath`）全是 ASCII：执行目录用真实路径。
  - 否则取得共享 alias：`<候选根>\ix-fw-<摘要>\runtime`，是指向真实 `ITERB_HOME` 的目录 junction。候选根依次为当前用户 `TEMP`（全 ASCII 用长路径，否则用 8.3 短路径）、`PUBLIC`（同上），不用普通用户不可遍历的 `SystemRoot\Temp`。摘要只由真实 `ITERB_HOME` 决定（与 IterxAI 桌面端此前自建的 alias 同一规则、同一路径），所以同一 `ITERB_HOME` 在每次调用、每个进程里得到同一路径；先复用任一候选根下已发布的有效 alias，都没有才在 `ITERB_HOME\.ascii-alias.lock` 跨进程锁里发布（私有随机目录里建好 ACL 与 junction，整目录原子改名）。alias 用完不删除；临时文件清理删掉 junction 后下次自动重建。
  - alias 根目录只授当前用户、SYSTEM、Administrators 完全控制、不继承；所有者不是当前用户的同名根不复用也不删除，换下一个候选根。自己的根里出现别的东西（junction 指向别处、多余文件）报 `HOME_ALIAS_CONFLICT`（`details.alias/root/target`），不删除；所有候选根都不可用报 `HOME_ALIAS_UNAVAILABLE`（`details.failures`）。
  - 之后所有模块、原生工具（编译、链接、烧录工具、模拟器）、构建目录与 core/目标文件/发现缓存键只见执行目录，`ctx.env.ITERB_HOME` 就是它；`ctx.hostPaths` 记下两者（`logical` / `exec` / `via`）。
  - 宿主只见自己给的路径：所有接收 `ctx` 的 API（`build`、`upload`、`prepare`、`dev`、`debug`、`prepareSimulation`、`simulationBuildPlan`、`simulate`、`simCapabilities`、`install`、`list`、`remove`、`boards`、`update`、`search`、`ports`、`monitor`、`lib`、`doctor`、`gc`、`newSketch`、`mirror`）的结果，`IterError` 的 `message` / `fix` / `details`，以及日志与 `onEvent` 事件里的执行路径都还原成宿主路径（反斜杠与正斜杠两种写法）；请求里宿主路径下的值（如 `prepareSimulation` 产物、`deviceBuild` 回传）换成执行路径，因此回执可原样交回。只换纯对象与数组里的字符串，`control`、`signal`、回调、`Buffer` 原样传下去。工具直通 stderr 的原始输出（人读模式）不经映射。
  - 宿主迁移：删掉自己的 alias 包装，直接把真实 `ITERB_HOME` 交给 `createContext` 即可；不删也照常工作。`runtimeInfo().features` 含 `'home.windowsAscii'` 的 iterb 才有本条行为，宿主可据此决定是否撤掉自己的包装。alias 路径与旧桌面端相同，既有缓存继续命中。
- 同一进程里并行的 `build` / `prepareSimulation`（例如设备版与仿真版同时构建）共用两样进程级东西：
  一是子进程并发上限（编译、发现阶段预处理、归档、链接、配方钩子合计不超过 `jobs`，即 `ITERB_JOBS` / 配置的 `jobs`，缺省为 min(逻辑核数, ⌊构建开始时的空闲内存 / 800 MiB⌋)，至少 1（800 MiB 是实测的单个编译器峰值加余量，Windows 上空闲内存不含可回收的备用页，偏保守）；
  尺寸取本进程第一个构建的 `jobs`，之后的调用给不同的 `jobs` 不改变它，要换就换进程）；烧录等非构建命令不受此限。
  二是进行中去重：两个构建同时缺同一编译单元（或同一发现阶段预处理）时只有一个真正运行，另一个等它写进全局缓存后复制；
  命中规则与平时相同，对它不成立（嵌入了对方构建目录、对方失败或被取消）就自己编。一个构建被取消只影响它自己，等待中的构建取消立即 `ABORTED`。
- 构建的工作目录与调用方无关：`build` / `prepareSimulation` / `simulate` 的内部构建把全部配方（编译、发现预处理、归档、链接、产物转换、钩子）放在固定目录 `ITERB_HOME/cache/cwd` 里执行（Windows 非 ASCII 构建目录照旧以构建目录为 cwd 并映射掉）。GCC `-g` 把编译时的 cwd 写进每个目标文件（`DW_AT_comp_dir`），以前它是宿主进程的 cwd：同一个库在两个工作树、两个宿主进程里编出不同的目标文件，全局目标文件缓存跨目录全部未命中。现在宿主从哪里启动都得到同一份目标文件、`core.a` 与 ELF；相对写法的 `libraries` 目录按宿主进程的 cwd 解析成绝对路径。烧录、调试等构建之外的配方仍在宿主进程的 cwd 执行。
- 全局缓存容量：`ITERB_HOME/cache/objects`（目标文件）、`cache/discovery`（依赖发现）与缺省位置的构建目录 `cache/builds/<键>`（没给 `buildDir` 时按 sketch 路径、FQBN 与属性分键）合计上限取 `ITERB_CACHE_LIMIT` 或 `config.json` 的 `cacheLimit`（字节数或 `500M` / `2G` 写法，1024 进制；缺省 `2G`；`0` 不设上限；写错报 `USAGE`）。
  按键目录最近最少使用淘汰：读或发布之前先把键目录的修改时间置为现在（构建目录在构建与仿真运行开始、结束时各置一次），编译了单元的 `build` 结束时与 `gc` 时从最久未用的删起，最近 10 分钟内用过的不删（所以合计可以暂时超出上限）；
  删除先改名再核对修改时间，改名前一刻被用到的还原，Windows 上有文件正被打开的跳过。正在读的构建拿不到被淘汰的条目时按未命中照常编译，不会读到半截条目。`gc({all: true})` 清空这两个缓存与 core 缓存。`gc({scope: 'build'})`（宿主的“清理编译缓存”）只动编译缓存：不看上限与最近使用，清掉全部未占用的构建目录与这两个缓存的键目录，构建中、仿真占用中的构建目录跳过且不等待，扫描后被用到的键目录还原；不碰 `downloads/`、`packages/`、`libraries/`、被取代的工具与 core 缓存（core 条目的读者逐个文件复制、不先 touch，读到一半被改名会让那次构建失败），因此与进行中的安装、编译可以同时进行；与 `all` 同给或其他 `scope` 报 `USAGE`。
  构建目录：正在构建（`build`、CMake 构建）或正在仿真运行（`simulate`，含交给它的 `artifact` 的构建目录）期间被占用，无论多久都不被淘汰，`gc` 也不动它（构建持有目录唯一的锁 `<buildDir>.lock`，淘汰与 `gc` 不等待地拿它、拿不到就跳过；仿真运行在同一把锁下登记占用标记 `cache/builds/.use-<键>-<pid>-*`，进程不在了就不算，由 `gc` 收走）；
  其余时间按上面的规则淘汰，`gc` 不看最近使用、清掉全部未占用的。临时目录里的 sketch 每次都是新键，以前只有 `gc` 才回收，现在同样受上限约束。
  宿主保存的 `prepareSimulation` 产物在构建目录被淘汰后 `simulate({artifact})` 报 `SIM_ARTIFACT_STALE`（产物文件不在了），重新 `prepareSimulation` 即可；给了自己的 `buildDir`（不在 `cache/builds` 下）的不受容量管理。
- 不给 `onEvent` 而给 `log`（与人读日志同接口的对象）时，它没实现的方法（如 `plan`、`phase`、`units`、`discovery`、`simtime`）当作不关心这类输出，不会报错。

### 2.1 构建与仿真的进度事件：`phase` / `units` / `discovery` / `simtime`

长构建、长仿真期间用来判断“在走还是卡住”、“正在做什么”。只增不改：原有 `step` / `progress` / `plan` 照旧，宿主忽略不认识的类型与字段。
每个事件都带 `t`（毫秒时间戳）；iterb 不发心跳，“距上次进度 N 秒”由宿主按最近一个事件的 `t` 计算。事件里没有绝对路径。

```js
// 构建进入一个阶段（按实际执行顺序；长的单步如一次大的预处理或链接，在开始时就发出，宿主可据此说出正在跑什么）
{ t, type: 'phase', scope: 'build', variant: 'device' | 'sim', sketch: 'Blink', fqbn: 'esp32:esp32:esp32c3:…',
  phase: 'discover' | 'sketch' | 'libraries' | 'core' | 'link' | 'image' | 'done', label?: string }

// 编译单元进度（sketch / libraries / core 三个编译阶段）
{ t, type: 'units', scope: 'build', variant, sketch, fqbn, phase: 'sketch' | 'libraries' | 'core',
  done, total, compiled, restored, shared, upToDate, waiting, waitingFor: ('device' | 'sim')[], current: string | null }

// 发现阶段逐文件进度（discover 阶段之内）
{ t, type: 'discovery', scope: 'build', variant, sketch, fqbn, phase: 'discover',
  done, total, cached, shared, probed, compiled, current: string | null }

// 仿真运行中的时钟
{ t, type: 'simtime', clock: 'virtual' | 'wall', virtualMs, targetMs: number | null, speed: number | null }
```

- `variant`：`prepareSimulation` / `simulate` 的内部构建是 `'sim'`，其余（`build`、`upload`、`dev`、`debug`）是 `'device'`；`build` 也接受 `variant` 参数，只影响这个标签。
  同一进程并行的设备版与仿真版构建据 `variant`（以及 `sketch`、`fqbn`）区分。
- `phase`：`discover` = prebuild 钩子 + 库发现（编译器预处理）；发现一结束就发 `sketch`，发现期间已开始、还没编完的 sketch 提前编译算在 `sketch` 阶段（以前要等它编完才发 `sketch`，
  增量构建时 sketch 的编译时间被记在 `discover` 里，看起来像“发现全部命中缓存还花了 10 秒”）；`image` = objcopy / size / postbuild 钩子（`label: 'objcopy, size and post-build hooks'`），
  给了 `data` 时文件系统镜像另发一次 `image`（`label: 'filesystem image'`）；`libraries` 的 `label` 是库的个数。
  无改动重编（链接戳命中）没有 `link` / `image`；构建失败或取消时没有 `done`，以抛出的错误为准。
  库源文件在 `discover` 阶段就真编译（“两遍合一遍”：判断某个库源文件缺哪个头文件的那次预处理，在编译命令与预处理命令等价时直接由一次真编译代替），`libraries` 阶段采纳这些目标文件、不再编译；
  所以 `libraries` 阶段常常很快结束，时间花在 `discover` 里（`discovery.compiled` 说明已编好几个）。
  sketch 自己的编译错误可能在 `discover` 阶段就抛出（sketch 的 include 链一定下就与剩余的库发现并行编译 sketch，能证明串行编译必然同样失败时立即报错、停掉在途的发现），此时没有 `sketch` 阶段事件（发现已经结束后才失败的，在 `sketch` 阶段抛出）；错误的码、信息、`details.stderr` 与串行时相同，`details.command` 是实际执行的命令（include 目录为 sketch 链定下时的集合）。提前编译不发 `units`，在 `sketch` / `libraries` 阶段被采纳的单元计为 `compiled`；sketch 提前编译等了并行构建的同一单元（两边构建同一个 sketch 目录、内容相同）时计为 `shared`。
  设备版与仿真版各用一份暂存 sketch 目录时，生成的 `.ino.cpp` 里 `#line` 带各自的绝对路径（与 arduino-cli 相同，进调试信息与 `__FILE__`），两边的 sketch 目标文件本来就不同，各编一份；构建同一个 sketch 目录才有可能只编一次，而且刚暂存的 `.ino.cpp` 要过了入缓存的落定窗口（写入后 1 s，目标文件缓存的既有规则：时间戳粒度之内刚写过的依赖不知道编译器读到的是哪一版，不入缓存、不共用）——改了 sketch 的增量构建里提前编译通常在这之前开始，两边仍各编一份。
- `units`：`done = compiled + restored + shared + upToDate`；`restored` = 从全局目标文件缓存复制、缓存里本来就有的单元；`shared` = 等同一进程里并行的构建（设备版 / 仿真版）编完同一单元后复制的（以前算在 `restored` 里，现在分开）；`upToDate` = 构建目录里本来就是最新的。
  `waiting` = 此刻正在等并行构建编同一单元的单元数，`waitingFor` = 被等的构建的 `variant`（去重排序，例如仿真版在等设备版时是 `['device']`）；等完计入 `shared`，被等的构建失败或取消时改为自己编（计入 `compiled`）。
  宿主可据此显示“等设备版编译中 N 个”。没有这三个字段的旧版 iterb 等价于 `shared: 0, waiting: 0, waitingFor: []`（它的 `restored` 含等来的）。
  `current` = 正在编译的单元的短名（`libraries` 阶段是库名，其余是源文件名），没有正在编的为 `null`。
  同一构建每 500 ms 至多一个（其间的变化在窗口结束时补发最新值），每个编译阶段结束时必有一个最终计数。
  `core` 命中 core 缓存时不编译，没有 `units`；`discover` 阶段没有 `units`，另发 `discovery`。CMake 工程路线（§10 的 `build` 走 CMake 时）不发这几类事件。
- `discovery`：`discover` 阶段里每定下一个源文件的结论（缺哪些头文件、导入哪些库）就更新。`total` = 目前已入队的源文件数（sketch 源文件 + 已导入库的源文件，导入新库时增长，事先不知道最终值）；
  `done = cached + shared + probed` = 结论已定的源文件数；`cached` = 结论全部来自发现缓存（没起进程），`shared` = 有一步等了并行构建的同一预处理，`probed` = 有一步由本构建自己预处理或编译；
  `compiled` = 发现期间已经真编译好的库源文件数（推测并行，可能先于 `done` 增长）；`current` = 正在等结论的源文件名（不带路径）。与 `units` 共用 500 ms 节流窗口；发现成功结束时必有一个最终计数（`done = total`），发现失败或取消时没有。
  不认识 `discovery` 类型的旧宿主照本节开头的约定忽略即可；计算“距上次进度 N 秒”时应把它也算作进度事件。
- `simtime`：固件开跑时先发一个（`speed: null`），运行中约每秒（墙钟）一个，结束时再发一个最终值。`virtualMs` = 当前仿真时刻；`targetMs` = 要求的时长（`--gdb` 等无限时长为 `null`）；
  `speed` = 上一间隔内仿真时间 / 墙钟时间（> 1 比实时快；间隔为 0 时 `null`）。`clock: 'wall'` 是 QEMU（经典 ESP32）：仿真时间就是运行的墙钟，`speed` ≈ 1。
  avr8js、rp2040js（含 `--gdb`，停在断点时 `speed` 为 0）、esp-emu（有无电路都发）、QEMU（有无电路都发）、Renode 的 STM32 桥接路线发；
  无电路的 Renode 板（SAMD21、UNO R4 WiFi、Due、Wio Terminal）是一次 Renode 子进程跑完，运行中读不到仿真时刻，不发 `simtime`。

## 3. 结束与取消：`signal` 与 `stoppedBy`

`build` / `upload` / `monitor` / `simulate` / `dev` / `debug` 都接受 `signal`。

- `controller.abort('user-stop')`：字符串 reason 原样写进仿真结果的 `stoppedBy`；非字符串 reason 记为 `'stopped'`。
- `simulate` 的 `stoppedBy` 其余取值：`'duration'`（跑满时长）、`'until'`（串口命中 `until`）、`'engine-exit'`（不接电路的 QEMU 自己正常退出，通常是固件重启而 QEMU 带 `-no-reboot`；`simulatedMs` 是实际跑到的时长。0.3.1 起，之前报成跑满的 `'duration'`）、`'fault'`（esp-emu 模拟器停机，结果带 `fault`，§18.3）。CLI 的 Ctrl+C 是 `'interrupt'`。
- 时长没有墙钟上限：esp-emu 与 ESP8266 无电路运行、Renode 会话都只在 120 秒（墙钟）毫无进展时判为卡死，抛 `SIM_TIMEOUT`（无电路的两种引擎 `details` 带 `serial` 与 `simulatedMs`）。0.3.1 起；之前无电路的 ESP 超过“30 秒加 30 倍时长”就停，记 `stoppedBy: 'wall-limit'`。
- `'deep-sleep-unmodelled-wake'`：ESP32 族固件进深睡时配了无法建模的唤醒源（ULP / LP 核），醒来的时刻不可知，运行停在入睡那一刻（§18.1），`stoppedAtUs` 是那一刻。
- `'light-sleep-unsupported'`：ESP32 族固件调用 `esp_light_sleep_start()`，而这次浅睡在这块芯片 / 这组唤醒源上不能如实仿真（`sleep.lightSleeps[i].unsupported.gap`，§18.5），运行停在入睡那一刻。
- 取消后结果照常返回（断言照常评估，没走到的时刻是 `CHECK_NOT_REACHED`，见 §6），不是抛错。
- 可选 `circuit.stopOnFailure: true` 在确定的原生检查失败时正常停止，结果带 `stoppedBy: 'check-failed'` 与实际固件时刻 `stoppedAtUs`（微秒）。同刻观测先完成，随后输入不再执行；未到达的检查/探针仍如实记为未完成。默认关闭，每条检查可设 `stopOnFailure: false` 豁免。点检查在原定时刻判定，窗口检查在原窗末判定，不把 `ever` 的中途未满足当成失败。
  esp-emu 接电路时观测不截断批次（§4.1 `clock`）：停止在 CPU 跑完越过检查点的那一批之后生效，`simulatedMs` 可能比 `stoppedAtUs` 晚至多一批（C3 25 µs），那一批里固件已经写出的串口照样在结果里；之后的刺激与观测都不执行。
- `monitor` 的结果是 `{port, baud, output, matched, reason}`，`reason` 为 `'matched' | 'timeout' | 'closed' | 'interrupted' | 'stopped'`。

### 3.1 下载、安装与锁

`build` / `upload` / `prepare` / `simulate` 的 `signal` 贯穿到按需安装：索引刷新、归档下载（与 30 分钟超时合并）、解包、等安装锁。`simCapabilities` 为纯本地只读查询，绝不触发联网索引刷新或平台安装。

- 取消时请求立即中止、半截的 `.part` 删除、锁释放，抛 `IterError` `ABORTED`（`details.reason` = abort 的字符串 reason，非字符串记 `'stopped'`）。
  已经在跑的仿真被取消不是错误（§3 上面的规则）；只有安装阶段被取消才抛 `ABORTED`。
- 安装锁是目录 `<目标>.lock`，里面记持有者 `{pid, host}`。同一主机上持有进程已不存在（宿主整树终止留下的锁）时立即回收，
  并清掉那个进程留下的解包暂存 `<目标>.extract-<pid>`；持有者还活着就一直等（安装锁与构建目录锁相同，0.3.1 起；之前等 10 / 60 分钟后抛 `STORE_LOCK_BUSY`），开始等和之后每分钟发一条 `info` 说明在等哪个进程；
  要放弃就 abort `signal`（抛 `ABORTED`）。`STORE_LOCK_BUSY`（`details: {path, pid, host}`）只剩取共享 ASCII 目录（§2）等满 10 分钟这一处。
  记不到持有者（旧版本留下的锁、别的主机上的持有者）按 30 分钟年龄回收。

## 4. 仿真：`simulate(ctx, req)`

```js
const control = {};
const result = await simulate(ctx, {
  sketch, fqbn, duration: '5s',
  platformVersion: '3.3.2',       // 可选：钉平台版本，透传给内部 build（缺省：iterb.lock → 已装最高 → 索引最新）
  buildDir,                       // 可选
  libraries: ['<额外库目录>'],     // 可选：同 build，透传给内部 build
  lockedLibraries: ['Name@1.2.3'], // 可选：完整库版本闭包；[] 隐藏全局库；不传时读取同平台 iterb.lock.json
  properties: ['k=v'],            // 可选：同 build；ESP 接电路时固件替身的同名属性（compiler.c.elf.extra_flags）接在调用方的值后面，两边都生效
  circuit,                        // 电路对象或 JSON 文件路径（§5）
  mediaRoots: ['<工程目录>'],      // 可选：刺激里的文件参数（vc0706 frame 的 file）允许读取的目录，绝对路径；不给 = 一律拒绝（§5.1）
  unsupported: 'report',          // 'fail'（默认）| 'report'（§7）
  expect: ['ready'],              // 串口正则断言（可选）
  until: 'DONE',                  // 串口命中即提前结束（可选）
  realtime: false,                // true：按墙钟配速（画布交互用）
  cpu: false,                     // true：CPU 采样，结果带 cpu（只在 esp-emu；其余引擎 SIM_CPU_UNSUPPORTED，见 §4.1）
  seed: 0,                        // 可选：运行种子，决定固件拿到的硬件随机数（ESP32 族接电路时；§17）。非负安全整数，不给 = 0
  signal,                         // §3
  onSerial: (chunk) => {},        // 串口输出实时回调（字符串片段）
  onDeviceEvent: (e) => {},       // 设备事件（§9）
  control,                        // simulate 启动后 control.send(stimulus) 可用（§5.2）
});
```

不支持的芯片抛 `SIM_UNSUPPORTED`；固件在仿真里跑不下去（如经典 ESP32 用 Wi-Fi）抛 `SIM_FIRMWARE_UNSUPPORTED`——这两种在任何策略下都抛错。
任一断言 `ok === false` 或串口 `expect` 未命中时抛 `SIM_EXPECTATION_FAILED`，`error.details` 里是完整结果。`ok === null` 不算失败。

### 4.1 结果

```
{
  engine, fqbn, simulatedMs, serial, pins, stoppedBy, notes, warnings?,
  clock: { controlled: boolean, reason?: string },
  firmware: { fqbn, elf?: {path, sha256}, image?: {path, sha256} },
  random: { level, via?, seed, reason? },   // 这次运行的随机数种子是否生效（§17）；每次都有
  expectations?: [{ pattern, ok }],
  devices?: { [id]: { type, powered, events, state, level, via? } },
  checks?: [ ... ],          // §6，顺序与 circuit.expect 的声明顺序一致
  probes?: [ ... ],          // §6.1，顺序与 circuit.probes 的声明顺序一致
  unsupported?: [ { device, type, code, reason, fix? } ],   // 给了电路就有（可能为空数组）
  text?: { level, via?, libraries?, code?, reason?, surfaces?, blind? },   // 屏上文字，给了电路就有（§14）
  fault?: { at, reason, pc, backtrace, report },   // esp-emu 模拟器停机时才有（同时 stoppedBy 'fault'），§18.3
  boot?: { level, via?, setup, setupAt?, starts?, setupEntries?, restarts?, panics?, reason?, startup? },   // 固件是否进了 setup()、每次重启与原因，给了电路就有（见下）；startup 只在 AVR
  sleep?: { level, via, deepSleeps: [...], sleptUs, awakeUs },   // 深度睡眠与快进（esp-emu 接电路时，§18）
  radio?: { linked: [{use, symbols}], wifi: {...} },   // ESP32 族：链进的射频用途与固件的 Wi-Fi 凭据、连接结果（§16）
  serialTimeline?: { segments: [{ us, text }], truncated },  // 电路接上（有固件时钟）时才有
  cpu?: { level: 'sampled', every, samples, total, harts: [{hart, pc, function}], hot: [{hart, function, share}], recent: [{hart, pcs}] },  // 请求 cpu: true 时才有（esp-emu）
}
```

- `serialTimeline`：串口输出按行切段，每段 `us` 是首字符交到主机时的固件时刻，`text` 含行尾换行；各段依次拼接与 `serial` 逐字相同，`serial` 的含义不变。
  `serial` 是运行结束（`simulatedMs`）之前到达主机的字节：硬件串口的字节在它那一帧的停止位结束时到达，结束时还在线上或还在发送缓冲里的字节不在结果里，与实物上同一时刻停止观察相同；例如 9600 波特时最后最多少一个字符时间（约 1 ms）内正在发的字符。要拿到完整的结尾，用 `until` 等那段文字，或让 `duration` 盖过发送所需的时间。
  宿主按场景步骤的时间区间切片，就能断言“这一步之后固件回了什么”。时刻精度：AVR / RP2040 / Renode 逐字节到达；esp-emu 在固件写出之后的第一个批网格点到达（最多晚一批：C3 25 µs、S3 16.7 µs，见下方 `clock`；固件等中断时同样按网格交付，精度不变），QEMU 按 UART 批次到达，最多晚一个运行时间片（约 3 ms）。
  最多 5000 段，超出记 `truncated: true`（保留最早的段）。没给电路或整块电路接不上时没有这个字段。

- `clock.controlled`：`avr8js`、`esp-emu`、`rp2040js`、`renode` 为 `true`（时间由仿真推进，可复现）；
  `qemu`（经典 ESP32）为 `false`，`reason` 说明它跑在宿主墙钟上，刺激与断言时刻随宿主负载漂移。
  接电路的 esp-emu 将 CPU 批次限制在下一个**可能改变固件输入**的截止之前：输入阶段的定时器（刺激、设备自己的定时器、发布、总线节拍）、3 ms 时间片边界（运行中注入在这里生效）与运行终点；
  观测（探针、断言、时间窗采样）不截断批次，CPU 跑过它们之后按各自的时刻补读——网格点之间主机侧的世界不变，补读到的就是那一刻的世界（与 CPU 停在那一刻读到的相同）。
  esp-emu（1.1.0 起，espressif/esp-emulator#50）用 `run_until` 走到截止：CPU 在等中断（`delay()`、等信号量时的 WAITI / WFI，两个核都可以）时模拟器快进到唤醒或到截止，先到者为准，到截止时还在等的核留在等待里；
  `cycles()` 是芯片时间（单核双核相同），主机每批之后按它的实际增量记时间。如果 `run_until` 仍越过了请求的边界，运行以 `SIM_UNSUPPORTED` 失败（`error.details.gap: 'deadline-overshoot'`，带 `asked` / `elapsed`），不返回精确计时结论；
  上游写明的唯一例外是 ESP32-C6 的 LP 核在跑时最多越过 9 个周期，iterb 同样如实拒绝。`run_until` 一个周期都没走、又没有停机或复位请求时以 `SIM_ENGINE_BROKEN` 失败，不空转。
  空闲的固件不再需要替身配合（esp-emu 1.0.0 时替身在空闲回调里按 RAM 信箱里的截止武装闹钟、主机直接写 WASM 线性内存，结果带 `clock.idleFastForward`；1.1.0 起这一层与该字段一起删除）。
  **观测不扰动固件**：只读的观测——探针、断言、`observe`、事件发布——不改变固件看到的任何东西，有没有它们，固件执行的指令、读到的时间与输入逐周期相同，
  结果里除了观测本身的记录，串口、`serialTimeline`、`pins` 的边沿时刻、`boot`、`sleep` 也逐项相同。avr8js 与 esp-emu（ESP32-C3 忙型与空闲型固件、ESP32-S3 空闲型固件）有固件级用例逐项核对（`test/sim/invariants-power-clock.firmware.test.mjs`）；
  rp2040js、Renode 与 esp-emu 的其余芯片（同一批网格）没有单独的固件级核对。avr8js 逐周期与外设交互，定时器只决定一步跑到哪；
  esp-emu 经固件替身与主机交互，主机对固件输出的处理（行协议请求及写回固件的回复、用户串口、入睡、固件自己的重启、Wi-Fi 帧、CPU 采样）只在**批网格**上发生：
  这次启动（上电或深睡唤醒）以来固件走过的周期数每满 4000（C3 25 µs、S3 16.7 µs；等中断的那段同样按周期计）是一个网格点，一批里固件发出的请求在这一批的网格点处理、回复在那一刻写回；
  固件请求复位或模拟器停机时 `run_until` 提前返回，那一刻也是处理点，同样只由固件的周期数决定。
  输入阶段的定时器落在两个网格点之间时，CPU 只是在那一刻停下让它生效，不改变网格；观测不让 CPU 停（esp-emu 1.0.0 的 `run_batch` 在 WAITI 快进时落点随请求大小变，那时观测切批会被固件读到；1.1.0 的 `run_until` 落点与切分无关，主机仍只按网格处理输出，所以这条照旧）。
  所以主机回复、入睡与唤醒时刻、等中断的落点只由固件自己的周期数与输入决定。
  刺激不同于观测：输入就是要改变固件看到的东西，它在自己的时刻写进模拟器（引脚电平、串口字节），固件从那一个周期起看到它；整机断电时，断电前最后一个网格点之后固件已经执行的输出先交给主机，然后才断电。
  因果对照（按 vs 不按跑两次比较）只应在 `controlled: true` 的引擎上做精确时刻比较；两次运行在第一个不同的刺激之前逐周期相同。
  墙钟引擎的时间线从模拟器进程启动算起，包含 ROM + bootloader + IDF 启动的模拟开销（经典 ESP32 宿主空闲约 3.5 s、满载 6–8 s 才进 `setup()`），
  在这类引擎上，刺激应跟着固件的可观察进度（串口输出、设备事件）经 `control.send` 注入，结束用 `signal`，而不是写绝对时刻。
  经典 ESP32 的 QEMU 在 CPU 运行中换频时会丢 FreeRTOS 节拍（第三方缺陷），iterb 默认按 IDF 启动频率仿真（结果的 `fqbn` 里可见 `CPUFreq`）；显式选别的频率会得到日志警告。
- `firmware`：本次实际运行的构建产物指纹。`elf` 只要构建产出就给；`image` 是引擎装进模拟器的镜像：
  AVR = `.hex`，ESP32 族（esp-emu、QEMU）= `.merged.bin`，RP2040 = `.bin`；Renode 直接加载 ELF，没有 `image`。
  ESP32 族在合并镜像上叠了内容时，装进去的是叠好的整片 Flash，`image` 指向它：有 `data` 时 `<buildDir>/data/flash.bin`（§11），电路里有 `provisioned` 的 `wifi-ap`（缺省就是）而没有 `data` 时 `<buildDir>/nvs/flash.bin`（§16.1）。
  宿主不要按扩展名判断，`path` + `sha256` 就是这次运行的镜像。
  `'report'` 下整块电路接不上时运行的是不带固件替身的设备构建，指纹也是它的。
- `warnings`：`[{driver, symbols, message}]`，链接审计发现的、当前电路里没有设备依赖的问题，以及运行中才发现的问题（如接了设备却没有固件串口打开那对引脚；固件最后一次启动后没进 `setup()` 时 `driver: 'boot'`）。
  I2C 地址冲突（同一地址头被多个器件同时应答，所有引擎）：`{driver: 'i2c-collision', symbols: [], code: 'SIM_I2C_ADDRESS_COLLISION', address, devices, count, firstMs, message}`，每个（地址, 应答者）组合一条。
  电路里多颗器件同址**不是**错误（出厂同址的 ToF 用 XSHUT / CE 逐颗启动改址是标准接法），只有固件让它们同时应答才算冲突。
- `boot`：固件是否走完启动、进了 `setup()`。ESP32 族接电路时由固件替身在 Arduino 核心调用 `setup()` 的那一刻报到：
  `{level: 'library', via: 'hal-shim', setup, setupAt, starts, setupEntries}`。`setup` 只看最后一次启动（上电、关电再开电各算一次；esp-emu 上固件自己重启也算，QEMU 看不到进程内的重启；`starts` 是次数），
  `setupAt` 是那次进 `setup()` 的仿真毫秒（没进为 `null`），`setupEntries` 是整次运行进 `setup()` 的次数。`setup: false` 表示固件卡在引导、IDF 启动或 C++ 全局构造函数里，
  `setup()` / `loop()` 一行都没跑：此时设备不动、屏不亮、断言失败都不说明 sketch 逻辑有错，宿主应当如实报“固件没启动到 setup()”，而不是“屏没点亮”；`warnings` 里同时有一条 `driver: 'boot'`。
  其余引擎没有这条报到、以及整块电路接不上（跑的是不带替身的设备构建）时为 `{level: 'unverifiable', setup: null, reason}`，不从串口文本猜。
  `boot.startup`（AVR，`avr8js`）：上电后 MCU 被复位按住、一条指令都不执行的时长，世界（同时上电的设备、刺激、定时器）照常走。
  `{level, us, fuses: {low, high?, extended?}, source, condition, startupCk, resetCk, ckHz, timeoutMs, vcc, powerOns: [{at, runAt}], bootloader: {file, executed: false, reason}, reason?}`。
  值由所选 FQBN 的 `bootloader.low_fuses` / `high_fuses` / `extended_fuses`（与烧录 bootloader 时写进芯片的同一组）按数据手册换算：
  ATmega328P DS40002061B §9 System Clock and Clock Options（ATmega2560 Atmel 2549 §10、ATmega32U4 Atmel 7766 §6 同表）——任何复位源释放后芯片再保持复位 tTOUT（看门狗振荡器计时，SUT/CKSEL 选 0 / 4.1 / 65 ms，VCC = 5.0 V 列；128 kHz 内部振荡器表为 4 / 64 ms），
  再数满时钟源的起振周期（16K / 1K / 258 / 6 CK）加 14 CK 才释放；手册写明从复位启动包括这两段，所以上电、外部复位、掉电检测复位与看门狗复位是同一个延时（仿真只有上电与关电再上电这一种复位，见 simCapabilities）。
  UNO、Nano、Mega、Leonardo 的低熔丝 0xFF（低功耗晶振 8–16 MHz、CKSEL0 = 1、SUT = 11，“crystal oscillator, slowly rising power”）：16 MHz 下 `us` = (16384 + 14) / 16 + 65000 = 66024.875 µs；Pro Mini 8 MHz 为 67049.75 µs。
  `ckHz` 是时钟源频率（CKDIV8 编程时是 `build.f_cpu` 的 8 倍）；`vcc` 是选表用的电压列，AVR 引擎按 5 V 供电建模（ADC 参考 AVCC = 5 V），3.3 V 板实物的 tTOUT 典型值是 3.0 V 列（69 ms 而不是 65 ms）。
  `powerOns` 每次上电一条：`at` 是上电时刻、`runAt` 是复位释放（第一条指令）的时刻，微秒。
  板卡没有熔丝数据、熔丝选了保留组合或没建模的低频晶振时 `level: 'unverifiable'`、`us: 0`、`reason` 说明原因，CPU 上电即执行（不编造延时）。
  `bootloader`：仿真装进 Flash 的只是 sketch 的 `.hex`，复位向量直接进 sketch，bootloader 不执行（`executed: false`）。按各自源码，UNO / Nano / Mini / Ethernet 的 Optiboot（`optiboot.c`：`if (!(ch & _BV(EXTRF))) appStart();`）与 Leonardo / Micro 等的 Caterina（上电复位且 sketch 存在时 `StartSketch()`）上电时直接跳进 sketch，与仿真一致；
  Mega 2560 的 stk500v2（`stk500boot.c` 只在看门狗复位时跳过）、Mega 1280、Nano（旧 bootloader 与 ATmega168）、Pro / Pro Mini 除 ATmega168 8 MHz 外的三档、Duemilanove 的 ATmegaBOOT（`bootloaders/atmega/Makefile` 里这些目标没有 `-DWATCHDOG_MODS`；有它的 Pro ATmega168 8 MHz 上电直接跳进 sketch）上电后先等串口编程命令、超时才进 sketch，实物上 sketch 开始得比仿真晚这段时间——仿真不执行 bootloader，不报这段。
  `restarts`：每次**不是上电**的启动一条 `{at, start, cause, reason, idfReason, panic, wake?, unexpected}`（§18.3）——固件自己复位（panic、看门狗、`esp_restart`）与深睡唤醒；
  `panics`：每次崩溃一条 `{at, start, core, pc, schedulerStarted, reason}`（Arduino 核心 panic 钩子给出的事实；`pc` 取 IDF 记下的异常帧，伪异常——协处理器、中断看门狗、`abort()`——同样是出错的指令，不是 0；`schedulerStarted` 为 false 表示崩在全局构造函数 / IDF 启动阶段）。有 `unexpected: true` 的重启时 `warnings` 另有一条 `driver: 'restart'`。
  **重启之后读到的状态来自一次新的启动，不是一次连续运行的结果**：宿主拿“某一刻的设备状态 / 串口输出”当通过证据之前，应先看这一刻之前有没有意外重启。

- `cpu`（请求 `cpu: true`，只在 esp-emu：ESP32-C3/C5/C6/H2/P4/S3）：固件卡在哪。引擎每跑一批指令（`every`，接电路 4000——批网格点、不随定时器切分、无头 20000）读一次各核 PC，环形缓冲只留最近 512 次（`samples`；`total` 是整次运行的采样数）。
  `harts` 是各核最后的 PC 与所在函数（ELF 函数符号，C++ 名字未还原；落在 ROM 等无符号代码里为 `null`），`hot` 是窗口里每核占比最高的 5 个函数（无符号的按 PC 计），`recent` 是每核最后 16 个 PC，
  交给 `xtensa-esp32s3-elf-addr2line -pfiaC -e <firmware.elf.path>`（RISC-V 芯片用 `riscv32-esp-elf-addr2line`）可定位到源码行。采样只读模拟器状态，不改变固件执行与时钟；不请求时不采样。
  典型读法：`boot.setup` 为 `true`、串口停在某一步、某核的 `hot` 被一两个函数占满 → 固件在那里忙等或死循环。例：ESP32-S3 上 Adafruit GFX + ESP32Servo 3.2.1，`hot` 落在 `ESP32PWM::checkFrequencyForSideEffects`
  （库在 MCPWM 路径上越界读 `timerCount[-1]`，GFX 带进的 SPI 对象排在它前面，循环上界成了一个互斥量指针，实物同样卡）。

### 4.2 构建一次、多次运行：`prepareSimulation` 与 `artifact`

一次验收要跑多次（自由观测、每个输入的“按 / 不按”对照……）时，不要每次都让 `simulate` 自己构建：

```js
const artifact = await prepareSimulation(ctx, { sketch, fqbn, wired: true, buildDir });   // 只构建，不运行；纯 JSON，可跨进程传
for (const run of runs) await simulate(ctx, { artifact, circuit: run.circuit, duration: run.duration, unsupported: 'report' });
```

- `wired`：之后的运行是否接电路（ESP 家族接电路时固件要带替身）；与 `simulate` 的 `circuit` 有无必须一致。
- 带 `artifact` 的 `simulate` 不构建：场景、刺激、断言、探针、时长都是运行参数，改它们不需要重新准备。`sketch` / `fqbn` 可省略（取自产物）；给了就必须与产物一致。
- 运行前核对 sketch 源文件（`.ino/.c/.cpp/.h/.S` 等，整个目录树）与产物文件的 sha256，任何一项变了、换了板卡或 sketch、接线方式不符、或引擎接不了这块电路（需要无替身构建）时抛 `SIM_ARTIFACT_STALE`，**不会偷偷重建**；收到后重新 `prepareSimulation`。
- 产物不覆盖额外库目录与已安装库本身的变化；宿主改了库或构建属性就重新准备。

#### 采用设备构建：`deviceBuild` 与 `simulationBuildPlan`

AVR、RP2040（不接电路）等板卡的仿真构建与设备构建是同一个配方（同一 FQBN、没有替身源文件与属性），再编一次只是重复劳动。宿主可以把同一份源码的设备构建结果交给 `prepareSimulation`，构建身份相同就直接采用、不再编译：

```js
const plan = await simulationBuildPlan(ctx, { fqbn, wired: false });   // 不构建：{fqbn（仿真 FQBN）, wired, sameAsDevice}
const device = await build(ctx, { sketch: compileSketch, fqbn, buildDir: deviceDir, lockedLibraries });
const artifact = await prepareSimulation(ctx, { sketch: simSketch, fqbn, wired: false, lockedLibraries, deviceBuild: device });
// artifact.deviceBuild: {adopted: true, identity} —— 产物就是设备构建目录里的固件；或 {adopted: false, differs: [...]} —— 照常构建了仿真版
```

- `sameAsDevice`：仿真构建请求与同参数的设备构建请求相同。ESP32 家族接电路时带替身（`false`），不接电路时仿真 FQBN 也可能改菜单（QEMU 的 Flash 模式与频率、默认 USB CDC 的板改走 UART，此时 `false`）；RP2040 接电路时带文字替身（`false`）；AVR 与其余不接电路的板卡为 `true`。宿主据此决定是先等设备构建再采用，还是与设备构建并行准备。
- `build` 的结果带 `identity: {schema: 'iterb-build-identity/1', firmware, parts: {sketch, recipe, libraries}, data}`（构建开始时、暂存 sketch 之前记下）：
  - `sketch`：主文件名 + sketch 源文件内容摘要（整个目录树，含 sketch 里的 `libraries/`；放在 sketch 里的构建目录不计）。**sketch 所在位置不计**：同一份源码暂存在另一个目录，身份相同。
  - `recipe`：板卡完整 FQBN、平台 `id@version` 与目录、工具闭包及实际目录、`properties`、额外源文件（路径 + 内容）。
  - `libraries`：可见库候选（平台与库存储的版本目录发布后不可变，按 名称@版本 + 目录；sketch 里的按相对路径；其余可变目录——`libraries` 根、sketchbook——另按每个文件的 路径:大小:修改时间）与库锁。
  - `data`：数据分区规格 + 数据目录内容摘要（没有 `data` 为 `null`），不进 `firmware`：镜像在固件之后单独生成。
- 采用条件：仿真构建请求此刻的身份（同一算法，不构建）与 `deviceBuild.identity` 的 `parts` 逐项相同；仿真请求带 `data` 时 `data` 也相同；设备构建的产物文件仍是它当时产出的字节（sha256）。采用时只发一个 `{type: 'phase', variant: 'sim', phase: 'done', label: 'device build reused'}`，没有编译单元；产物的 `buildDir` 是设备构建目录，之后的 `simulate({artifact})` 照常逐次核对（设备构建目录被下一次编译改写 → `SIM_ARTIFACT_STALE`）。
- 任何一项不同（`differs` 取 `'identity'`（结果没有身份）、`'sketch'`、`'recipe'`、`'libraries'`、`'data'`、`'artifacts'`）就照常构建仿真版，产物如实带 `deviceBuild: {adopted: false, differs}`，并写一条 `info`。不放宽、不猜。
- 采用后运行的就是设备固件本身：与在仿真 sketch 目录里重编相比，只可能在调试信息与 `__FILE__` 里的 sketch / 构建目录路径上不同。

## 5. 电路

```json
{
  "devices": [ { "id": "btn", "type": "button", "pins": { "pin": "D2" } }, { "id": "led", "type": "led", "pins": { "pin": "D13" } } ],
  "stimuli": [ { "at": "100ms", "device": "btn", "action": "hold", "ms": 100 }, { "at": "1s", "power": false } ],
  "expect":  [ { "device": "led", "path": "on", "from": "105ms", "to": "195ms", "mode": "always", "equals": true } ],
  "observe": ["D13"],
  "probes":  [ { "pin": "D13", "path": "level", "from": 0, "to": "1s", "every": "100ms" } ]
}
```

- `observe`：运行中要发 `pin` 事件（§9）的 MCU 引脚：引脚名列表，或 `"all"`（运行中电平变化过的每一只脚）。省略 = 不发。
- `expect` / `probes` 的目标是设备（`device`）、MCU 引脚（`pin`）或屏上文字（`text`：`"*"` 或显示设备的 id，§14），三者恰好给一个。引脚名与设备接线同一套（`D13`、`LED_BUILTIN`、`GPIO2`、`GP25`、`PA5`……，
  板卡 variant 的名字在所有引擎上都认），未知引脚在固件上电前以 `SIM_PIN_UNKNOWN` 失败。只有板载 LED 的项目传 `{devices: [], observe: [...], expect: [...]}` 即可。
- 虚拟网 `net:<名字>`（字母、数字、`_.-`，最长 64）：器件之间不经过 MCU 的连线，任何引擎都认。例如缓冲器输出接灯带输入：`{type: 'buffer', pins: {a1: 'GPIO5', y1: 'net:LED_DIN'}}` 与 `{type: 'ws2812', pins: {din: 'net:LED_DIN'}}`。
  电平算式与 MCU 引脚相同，但不作为 MCU 输入回灌固件；`observe: 'all'` 不含虚拟网，需要时显式列出（`observe: ['net:LED_DIN']`），断言 / 探针的 `pin` 也可以写虚拟网。

时间写法：数字 = 毫秒（≥ 0），字符串 = `"200ms"`、`"1.5s"`、`"2m"`（无单位的字符串按秒）。

### 5.1 定时刺激

| 形态 | 含义 |
| --- | --- |
| `{at, device, action, ...args}` | 设备动作（`simDevices()` 列出每类设备的 `actions`） |
| `{at, device, power: bool}` | 拨这个设备自己的电源开关（开 / 关） |
| `{at, power: bool}` | MCU 关电 / 开电（冷启动；同供电设备在 MCU 引脚释放前停止接收边沿，`power: "external"` 的设备继续运行并能感知电平变化） |

**设备有电 = 它自己的开关开着，且它的供电来源有电。** 供电来源：缺省是 MCU 的整机电源；`power: "external"` 的设备是自己的外部电源，整机关电、开电都不影响它（这个世界里外部电源一直有电）。
两种 `power` 刺激各改各的一项，互不覆盖：每个设备的开关缺省是开着的，只有 `{device, power}` 改它；整机电源只有 `{power}` 改它。所以

- 单独关掉的设备，整机关电再开电后**仍然没电**，要再发一次 `{device, power: true}`；
- 整机没电时 `{device, power: true}` 只是把开关拨到开，MCU 供电的设备**此刻仍然没电**，整机开电时才随之上电；
- 结果里 `devices[id].powered` 是此刻实际有没有电（上面两项的“且”）。

设备的上电 / 断电（含随整机一起的）只在实际供电变化的那一刻发生一次：开关开着的设备整机开电时上电，已经没电的设备再遇到整机关电不再断电一次。
| `{at, console: "text"}` | 往固件控制台串口打字 |

设备动作的参数在规范化时按设备自己的校验表检查（如 `uart-peer` 的 `send`、`ble-central` 的 `uuid`/`handle`、`i2s-mic` 的 `samples {data: 16 位有符号整数数组}`），`set` 以外的每个动作都有这张表（不读参数的动作也声明），缺参数、类型不对（数字不收字符串）、越界都以 `SIM_CIRCUIT_INVALID`（退出码 USAGE）失败，`message` 为 `device "<id>" (<type>) action "<动作>": <参数与期望>`，如 `device "mic" (i2s-mic) action "samples": "data" is required (array of 16-bit signed PCM integers -32768..32767)`；不会在仿真途中抛错。

**刺激里的宿主文件（`mediaRoots`）**：刺激来自电路数据或运行中注入（可能由 AI 生成），所以引用宿主文件的参数默认拒绝。目前只有 `vc0706` 的 `frame {file}`；同一动作的内联形态 `frame {data: base64}` 不受影响。
- 宿主用 `simulate({mediaRoots: [dir, …]})`（CLI `iterb sim --media-root <dir>`，可重复，相对当前目录）明确授权目录，通常是工程目录和 / 或素材目录。每项必须是已存在的本地目录的绝对路径，UNC 路径、相对路径、不存在或不是目录在构建前报 `USAGE`。iterb 不会自动授权 sketch 目录（宿主常在暂存副本里构建）。
- `file` 为相对路径时相对第一个根；绝对路径必须在某个根之内。判定按真实路径：根与文件都经 realpath（解开 `..`、符号链接与 Windows junction），文件的真实路径必须落在某个根之内且是普通文件。UNC / 设备路径（`\\server\share`、`//host/share`、`\\?\`、`\\.\`）在访问文件系统之前就拒绝。
- 没给 `mediaRoots`、逃逸、不存在都以 `SIM_CIRCUIT_INVALID` 失败（定时刺激在加载电路时，运行中注入在 `control.send` 时同步抛出），`message` 形如 `device "cam" (vc0706) action "frame": "file" "../x.jpg" resolves to "…", outside the media roots (…)` 或 `… "file" reading host files is not allowed: no media root is configured …`。
- 通过校验的文件在规范化时就读出：定时刺激在加载电路时读，运行中注入在 `send` 时读。设备模型只拿到字节，调度时不再按路径读一次。

`{device: <wifi-ap>, power: false}`：只撤下 AP 后面的虚拟局域网（不再接帧、不再应答、TCP 会话清空；声明了 broker 时它的网络连接全部按非正常断开结束，`disconnect: 'lan-down'`，遗嘱照发，保留消息与持久会话留在 broker 里），上电后恢复应答。
关联与信标由 esp-emu 0.51 内建的软 AP 维持，它没有关射频 / 踢站点的接口（实测改 SSID、口令也不会让已关联站点断开），
所以**固件看不到 `WIFI_EVENT_STA_DISCONNECTED`**，`WiFi.status()` 仍是已连接，只会看到 DNS / HTTP / UDP 超时。“断网后重连”的场景目前验证不了。

### 5.2 运行中注入

`control.send(stimulus)`：同上四种形态（`at` 被忽略），校验失败同步抛 `SIM_CIRCUIT_INVALID`，生效点是下一个时间片边界（iterb 正在处理注入时由回调发出的除外，见下文“同刻追加”）。
固件深睡时没有时间片（虚拟时钟按事件推进，§18.1），生效点是运行循环的下一次迭代，可能落在睡眠中的任意时刻；需要落在确定时刻的输入写进 `circuit.stimuli`。
指向 `unsupported[]` 里设备的刺激没有目标，不生效。

**同刻追加**：iterb 应用一批注入时（时间片边界），这些注入同步产生的事件交给 `onDeviceEvent` / `onSerial`；宿主在这些回调里同步 `control.send` 的刺激
在**同一仿真时刻**、紧接着触发它的那一批、按发出顺序生效，它们再引起的回调里发出的同理（下一代），全部生效之后 CPU 才再执行、时钟才再走。
典型用法是跟着固件进度做电源循环：在 `{device: null, kind: 'power', data: {on: false}}` 的回调里 `control.send({power: true})`，上电与断电是同一个 `us`，固件随即冷启动
（MCU 关电时 CPU 不执行，运行循环一步走到下一个定时器或终点，这条上电过去会被推到那时，受控时钟引擎上常常是运行终点，固件再没启动）。
同一时刻内的次序：处理注入时，到这一刻为止到期的定时器（`circuit.stimuli`、断言与探针，按 observe → input → settled）已在上一步结束时全部跑完，然后才是这一刻的注入及其同刻追加；
所以 at 断言、探针与窗首采样看不到同一时刻的注入，注入的效果从下一次观测起可见（例外：运行开始前就排队的早到注入在第一次处理时生效，早于 0 时刻的定时器）。追加的刺激在这一刻新排的定时器（如设备的 0 延时动作）之前生效，那些定时器随后按阶段次序在同一时刻触发。
代数有界：同一时刻最多 64 代追加（第 0 代是到达这一边界时已排队的注入）。每一代都只因宿主对上一代的事件同步作出反应而存在，其间仿真时间不动；
跟随式驱动每次观察只推进一步（`test/sim/follow.mjs`），合法脚本的代数就是同一时刻内接连完成的步骤数，而“每个刺激的事件再发刺激”的反馈环在任何界限下都停不下来。
超过界限以 `SIM_STIMULUS_LOOP` 失败（`details: {us, depth, pending}`，`pending` 是还没生效的前几条），不截断、不顺延。
这一条对所有引擎相同；墙钟引擎（QEMU）的“同一时刻”是同一次处理注入的那一刻，QEMU 的整机上电 / 断电等进程确认后才发 `power` 事件（不在处理注入的过程中），所以它的电源回调里发出的刺激照旧在下一次处理时生效。

## 6. 断言（`circuit.expect`）与结果

算子（至少一个，全部满足才算满足）：`equals`（深度相等）、`near: [值, 容差]`、`min`、`max`、`matches`（正则，对 `String(值)`）、`runs`（区间表，见 §6.2）、`changes`（只配 `mode: "changes"`，见 §6.2）。
`path` 是设备 `state` 上的点路径，如 `pixels.0`、`frame.sha256`；引脚目标的 `state` 是

```
{
  level: 0 | 1 | null, driven: boolean, dutyPct: number | null, frequencyHz: number, transitions: number,
  totalHighMs: number, totalLowMs: number, lastHighMs: number | null, lastLowMs: number | null,
  timing: 'controlled' | 'wall', peripheralClock: string | null
}
```

`peripheralClock`：这只脚此刻由硬件外设输出方波、引擎不逐沿回放时给出来源，读数按外设配置算（ESP32 族替身的新版 I2S：通道 enable 到 disable 之间 BCLK `'i2s-bclk'` = 采样率 × 槽宽 × 2、WS `'i2s-ws'` = 采样率，占空比 50%，`level` 是此刻的理想电平，`transitions` 与高低电平时长按方波累计；整机掉电撤销）；没有时为 `null`。方波不进引脚电平算式，按电平读这只脚的设备看到的是静态电平（I2S 数据经总线枢纽到达设备，不靠引脚）。

`level` 是引脚上的电平（MCU 输出 ?? 外部强驱动 ?? 外部上下拉 ?? 内部上下拉 ?? 浮空 `null`），`driven` = MCU 自己在输出驱动，
`dutyPct` / `frequencyHz` 是边沿计量（与 `led` 同一个 EdgeMeter；没有周期信号时 `null` / `0`）。周期要由**相邻两个完整周期**（三个上升沿）确认，且两者相差不到 3 倍（与“多于 3 个周期没有边沿 = 信号已停”同一尺度）；
只有一个上升沿间隔时只是候选，不报周期——开机时 `pinMode(OUTPUT)` 先输出 0 再被写成静音电平的毛刺，加上很久之后的第一次真实动作，不会被当成一个占空比约 0 % 的慢周期。
此时读数就是稳态电平（`led` 的 `on`、引脚的 `level`）。引脚断言的 `level` 是 `device`。
引脚时长的单位为毫秒：累计值包含当前高电平或低电平的已持续时间，最近时长只记录已完成的区间；未完成过该电平区间时为 `null`。浮空时间不计入高、低电平时长，时钟来源见 §12。

| 形态 | 写法 | 评估时刻 |
| --- | --- | --- |
| 结束时 | `{device, path, <算子>}` | 仿真结束时 |
| 某一时刻 | `{device, path, at, <算子>}` | `at`，在该时刻排定的输入之前（见下文“同一时刻的次序”） |
| 时间窗 | `{device, path, from, to, mode, every?, <算子>}` | 半开区间 `[from, to)`：从 `from` 起按 `every`（默认 `1ms`）采样直到 `to`，窗首采样在 `from` 时刻的输入生效之后，其余采样（含 `to` 的窗末采样）在该时刻的输入之前；窗口开着时该设备每次发事件（§9）额外采样一次，引脚目标每次电平变化额外采样一次 |

时间窗 `mode`：

- `always`：每个采样都满足 → `ok: true`；`firstAt` = 第一次**不满足**的时刻。
- `never`：没有采样满足 → `ok: true`；`firstAt` = 第一次**满足**（即违反）的时刻。
- `ever`：至少一个采样满足 → `ok: true`；`firstAt` = 第一次满足的时刻。
- `changes`：记录窗内目标值的每一次变化，窗口走完才判定（算子只能是 `changes`，见 §6.2）。

`firstAt` 单位是**微秒**（仿真时钟）；`actual` 是 `firstAt` 时刻的值，没有 `firstAt` 时是窗末的值；`samples` 是实际采样次数。
采样只读目标设备的 `state()`。事件补采能抓住“发事件”的变化（按键 press/release、DHT read、I2C transaction、灯带 pixels…）；
`light` / `frame` / `position` 等合并发布的事件（33 ms）抓不住比 `every` 还短的电平脉冲，需要时把 `every` 调小，或直接对引脚断言（引脚按边沿补采，任何脉冲都不漏）。

**同一时刻的次序**（所有引擎相同，由仿真时钟上的调度器保证，不靠时间偏移）：同一个仿真时刻 `t` 上先做观测，再生效输入，最后做窗首采样。

- 观测 = `at` 断言、`at` 探针、时间窗 / 时间网格在 `t` 的采样（窗首除外）。它看到的是 `t` 之前排定的一切，加上固件跑到 `t` 为止做的事；
  `t` 时刻排定的任何输入——定时刺激、`hold` 结束时的松开这类设备自己的定时动作——都还**没有**生效。
- 所以 `at: t` 的值是“`t` 时刻输入之前的状态”：场景按步排时，步界 `t` 上的探针就是上一步的结束值，不会读到下一步在同一时刻的按键。
- 时间窗是半开区间 `[from, to)`：窗首看到 `from` 时刻的输入生效之后的状态，窗末（`to`）看到 `to` 时刻的输入生效之前的状态，`to` 时刻输入引起的事件不补采。
  相邻两步的窗 `[a, b)`、`[b, c)` 正好首尾相接：`b` 时刻的按键只属于后一个窗。`from === to` 的窗只有 `t` 时刻的那一次观测（与 `at` 相同）。
- 结束时（没有 `at` / `from`）的断言与探针在运行结束、一切都跑完之后读。
- 事件（§9）的 `us` 是事件发生的仿真时刻；`t` 时刻的输入引起的事件带 `us = t`。按步统计事件时用与窗口相同的 `[from, to)`。

非法组合在固件启动前以 `SIM_CIRCUIT_INVALID` 失败：`at` 与 `from/to/mode/every` 同时出现、缺 `from` / `to` / `mode`、`mode` 不在四者之中、`from > to`、`every ≤ 0`、
时间不是 ≥ 0 的数字或时长字符串、没有任何算子、`changes` 与 `mode: "changes"` 不成对或与其它算子混用、`runs` / `changes` 的写法不合法（未知键、范围不是 `[min, max]`、没有任何可能失败的条件）。

### 6.1 探针（`circuit.probes`）

只读不判：`expect` 仍然必须带算子，“只想采样某路径的值”用探针。探针不接受算子，也没有 `mode`。

| 形态 | 写法 | 记值时刻 |
| --- | --- | --- |
| 结束时 | `{device \| pin, path}` | 仿真结束时 |
| 某一时刻 | `{device \| pin, path, at}` | `at`，在该时刻排定的输入之前（§6“同一时刻的次序”） |
| 时间网格 | `{device \| pin, path, from, to, every?}` | 从 `from` 起每 `every`（默认 `1ms`）一次直到 `to`，含两端时刻；与时间窗同一次序（`from` 的值在该时刻输入之后，其余在之前）；不做事件补采 |

结果：

```
{ device | pin, path, at? | from, to, every?, values: [{ us, value }], complete: boolean, level?, code? }
```

- `value` 是那一刻 `state` 上该路径的深拷贝（之后状态再变不影响已记的值），路径不存在为 `null`；`us` 是仿真时钟微秒。
- `complete`：仿真走到了探针的最后一个时刻；提前结束时 `values` 只含走到的部分。
- 目标设备在 `unsupported[]` 中（或整块电路接不上）：`values: []`，`level: 'unverifiable'`，`code` 同断言。

### 6.2 节奏断言：`runs` 与 `changes`

“每轮响 3 声、每声 0.5 秒、间隔 0.25 秒”“移动间隔从 160 ms 逐步缩短到 80 ms”这类需求判的是**一串变化**，点值断言与 always/ever/never 表达不了。

**`runs`：开关量的工作区间。** `led`、`switch-actuator`、`speaker` 的 `state.intervals` 是按开始顺序的工作区间表 `[{atMs, ms, ongoing?}]`
（与 `onCount`、`lastOnMs` 同一个计量器，按引擎边沿计、不取整；扬声器一段声音从第一个上升沿到最后一个边沿；正在进行的那段 `ms` 算到读取时刻并标 `ongoing: true`）。
最多保留 256 段，更早的段丢弃并计入 `intervalsDropped`。区间表在结束报告与断言里看；逐边沿发的 `switch-actuator` 事件不带它。

`{device, path: "intervals", [at], runs: {from?, to?, count?, onMs?, gapMs?}}`：选出开始时刻（毫秒）在 `[from, to)` 内的段（缺省为全部），
`count` 是段数（整数或 `[min, max]`），`onMs` 是每段时长范围，`gapMs` 是相邻两段之间的间隔范围（后一段开始 − 前一段结束），都是闭区间，至少写一项。
边沿来自区间计量本身，不依赖采样或 33 ms 的合并发布：短于发布间隔的脉冲逐个计数。例：`{device: "bz", path: "intervals", runs: {from: 30000, to: 32000, count: 3, onMs: [450, 550], gapMs: [200, 300]}}`。

**`changes`：任意状态的变化时刻。** `{device, path, from, to, mode: "changes", every?, changes: {count?, intervalMs?, trend?, toleranceMs?, mergeWithinMs?}}`：
窗首采样定初值，之后值（深比较）每变一次记一个时刻。除时间窗的定时与事件补采外，设备**标记状态变化的那一刻**也补采（不等 33 ms 的合并发布），所以记下的是变化本身的时刻。
`mergeWithinMs` 把相隔不超过该值的连续变化并成一次（一次重绘分几笔写入屏幕时用），合并后取第一笔的时刻。
`count` 是变化次数，`intervalMs` 是相邻两次变化的间隔范围，`trend` 是间隔的趋势：`decreasing` / `increasing`（逐个不反向，`toleranceMs` 内算持平，且最后一个间隔比第一个确实小 / 大超过容差；至少要两个间隔）、
`nonincreasing` / `nondecreasing`（只要求逐个不反向）。至少写 `count`、`intervalMs`、`trend` 之一。
结果的 `actual` 是 `{changes: [毫秒…], intervals: [毫秒…]}`（合并后），`values` 是每次变化后的值（最多 64 个）。窗口没走完时 `ok: null`、`code: "CHECK_NOT_REACHED"`。
例：`{device: "oled", path: "frame.sha256", from: "2s", to: "12s", mode: "changes", changes: {trend: "decreasing", mergeWithinMs: 20}}`。

结果条目：

```
{ device | pin, path, at? | from, to, mode, <算子回显>, ok: true|false|null, actual, firstAt?, samples?, level, code? }
```

- `level` = 该设备的 `level`（§8）。
- `ok: null` 时 `level: 'unverifiable'`，`code` 说明原因：设备在 `unsupported[]` 中 → 该条目的 `code`；仿真在断言时刻 / 窗末之前就结束了 → `CHECK_NOT_REACHED`
  （时间窗在结束前已经定论的照常给出 `true`/`false`）。

## 7. `unsupported: 'report'`

默认 `'fail'`：引擎接不了的设备让整次仿真失败（`SIM_DEVICE_UNSUPPORTED`，CLI 与 CI 用）。
`'report'`：这些设备不实例化，列入 `unsupported[]`，其余设备照常运行。`code` 枚举：

| code | 含义 | 对应的 `'fail'` 行为 |
| --- | --- | --- |
| `DEVICE_CAPABILITY_MISSING` | 引擎缺该设备需要的能力（如 AVR 没有 `i2s`） | `SIM_DEVICE_UNSUPPORTED`，`details.gaps` |
| `DEVICE_DRIVER_BYPASSED` | 链接审计：固件用的驱动绕开了替身（TFT_eSPI、`spi_device_*`…），设备收不到数据 | `SIM_DEVICE_UNSUPPORTED`，`details.driver` |
| `DEVICE_TAKEOVER_MISSING` | ESP 上 DHT / HC-SR04 / DS18B20 没走接管入口（Adafruit DHT 库 / `pulseIn()` / OneWire 库） | `SIM_DEVICE_UNSUPPORTED`，`details.driver = '<type>-takeover'` |
| `ENGINE_NO_DEVICE_PORT` | 该引擎 / 板卡不能接外设世界（SAMD21、UNO R4、Due、Wio 的 Renode 档案） | `SIM_DEVICE_UNSUPPORTED` |

`ENGINE_NO_DEVICE_PORT` 是整块电路接不上：固件仍然（不带替身地）无电路运行，全部设备进 `unsupported[]`，`devices` 为 `{}`。
同一设备只记第一条原因（能力缺口优先于链接审计）。`reason` 是人读句子，`fix`（有时）是修改建议。

## 8. `level` 与 `via`

`level`（“查得有多真”）：

| level | 含义 |
| --- | --- |
| `device` | 固件里驱动设备的代码真实运行，设备模型从引脚 / 总线得到数据（默认）；ESP32 族上的 `ds18b20` 也是：DallasTemperature 与固件的 1-Wire 命令照常运行，只有 OneWire 库的位时序换成逻辑时隙（`via: 'onewire-library-takeover'`） |
| `library` | 库的读取入口被替身接管，库的通信代码没有运行：ESP32 族上的 `dht`（Adafruit DHT 库）；屏上文字（`text` 目标，事实来自图形库的绘制入口，§14） |
| `interface` | 只查接口层面：总线监视器 `i2c-monitor`、`spi-monitor`（§15）只看见 MCU 在总线上收发了什么，不知道器件会怎样反应；这是设备定义自带的上限，不论数据经哪条路径到达 |
| `unverifiable` | 查不了（只出现在断言上） |

`via`（外设到达路径，只是说明，不影响 `level`）：

| via | 出现在 |
| --- | --- |
| `hal-shim` | ESP 家族接电路时的全部设备：Arduino HAL 被固件替身接管，库代码照常运行 |
| `pulsein-takeover` | ESP32 族上的 `hcsr04`：`pulseIn()` / `pulseInLong()` 由设备模型应答 |
| `dht-library-takeover` | ESP32 族上的 `dht` |
| `esp-emu-radio` | esp-emu 上的 `wifi-ap`：Wi-Fi 帧由模拟器自己的射频模型收发 |
| （无） | AVR、RP2040、STM32：芯片外设模型直连引脚 |

规则是数据表（`src/sim/esp/link-audit.mjs` 的 `TAKEOVER_PATHS` 与端口的 `via` / `capVia`），流程里没有芯片分支。

模拟输入能力按真实芯片脚判断：AVR Nano/Pro Mini 的 A6/A7 只允许 ADC，不参与数字驱动或观测（`SIM_PIN_NOT_DIGITAL`）；UNO 没有这两个脚（`SIM_PIN_UNKNOWN`）。ESP 按 `src/sim/esp/adc-pins.json` 的固定 IDF 物理通道，板卡别名先解析为 GPIO；非 ADC 脚拒绝电压注入（`SIM_PIN_NOT_ANALOG`）。物理映射不意味着模块一定引出该脚。

ESP Arduino `analogRead` / `analogReadMilliVolts` 接管先询问固定 SDK 的引脚映射。C3 GPIO5 仍是物理 ADC2，但默认 SDK 禁止 ADC2 oneshot；经典 ESP32 ADC2 则检查真实 SDK 锁（Wi-Fi 使用同一把锁）。这些错误的 Arduino 返回是 0，分别在 `warnings` 以 `SIM_PIN_NOT_ANALOG`、`SIM_ADC_ONESHOT_UNSUPPORTED` 或 `SIM_ADC2_BUSY` 区分，不是有效 ADC 采样。经典 QEMU 不模拟 Wi-Fi 射频；S3 ADC2 允许采样，警告 `SIM_ADC2_ARBITRATION_UNMODELED` 表明模拟器不观察 PWDET 竞争、不会预测单次无效结果。原生 IDF ADC 读取、DMA、衰减及校准的硬件行为不由该 Arduino 接管证明。

## 9. 设备事件（`onDeviceEvent`）

```
{ us, device: id | null, kind, data }
```

`us` 是仿真时钟微秒（运行结束时的最终发布带结束那一刻，不会小于之前的事件）。合并发布类事件每 33 ms 最多一次且内容不变不发；每个设备在仿真开始后的第一个发布窗口（33 ms）先发布一次初始内容，固件始终不改变其输入的设备（如引脚一直写成与片内下拉相同电平的 H 桥）也在运行中给出基线；其余在发生时立即发。

| kind | 来源设备 | data |
| --- | --- | --- |
| `frame` | ssd1306 / sh1106（及 SPI 版）、st7789、ili9341 | `{format, width, height, sha256, data, on, inverted, …}`；`format` 为 `mono1-msb-rows`（单色，每行按位、高位在前）或 `rgb565be`；`data` 是 base64（显存内容，开关不改写像素）；面板开关见下 |
| `light` | led | `{on, dutyPct, frequencyHz}`；`on` 只在引脚处于导通电平时为真（高有效 = 1，`activeLow` = 0），浮空不亮；`dutyPct` 是导通时间占比（浮空不计入）；`dutyPct` / `frequencyHz` 只在导通—熄灭确实在重复时给出（§6 的周期确认），否则为 `null` / `0`，此时以 `on` 为准 |
| `switch-actuator` | switch-actuator | 初始或工作状态改变时发布 §12 的完整状态；结束事件带该次已完成的时长 |
| `amp` | audio-amp | `{on, shutdown, muted}`（§12），变化时合并发布 |
| `output` | ad9833 | `{waveform, status, outputHz, phaseDeg}`（§12），变化时合并发布 |
| `pin` | `device: null`（`circuit.observe` 里的 MCU 引脚） | `{pin, level, driven, dutyPct, frequencyHz}`；`pin` 是引擎的规范名（AVR `D13`、ESP `GPIO2`、RP2040 `GP25`、STM32 `PA5`） |
| `serial` | uart-peer、uart-bridge | `{direction: 'rx' \| 'tx', hex, text, bytes}`：`rx` 是外设收到的字节（合并发布），`tx` 是 `send` 发出的字节（立即发） |
| `modem` / `sms` / `sms-received` / `call` / `ready` | at-modem | `modem` 发布 `{registered, smsSent, lastSms, call}`；`sms` 是固件发出的一条短信 `{to, text, charset, mr}`，`sms-received` 是注入的来短信 `{index, from, text}`（`index` 为 null：按 `+CNMI` <mt> 2 用 `+CMT` 直接送给固件、没有存储），`call` 是通话状态变化 |
| `bridge` / `mode` / `connected` / `disconnected` / `dropped` | uart-bridge | `bridge` 发布 `{mode, connected, airSent, airReceived}`；空中一侧的字节走 `serial`（`rx` = 模块从 MCU 收到并发到空中，`tx` = 注入的空中字节） |
| `event` | uart-event | `{event, hex, bytes}`：模块按帧格式发出的一帧 |
| `fingerprint` / `image` / `search` / `store` | fingerprint | `fingerprint` 发布 `{templateCount, lastSearch, enrolled}`；`search` 带 `{command, finger, code, page, score}` |
| `can` | mcp2515 | 一帧在总线上结束时：`{direction: 'tx', id, ext, rtr, dlc, data, buffer, at, loopback}`（固件发出，`data` 为十六进制）；`{direction: 'rx', id, ext, rtr, dlc, data, accepted: true, buffer, filter, rolledOver, at}`（装入接收缓冲）或 `{direction: 'rx', …, accepted: false, reason}`（`filters`、`RX0OVR`/`RX1OVR`、`asleep`、`config mode`、`loopback`、`bit timing`、`bit rate`） |
| `position` | servo | `{attached, pulseUs, periodUs, angle}`；`mode: 'continuous'` 另带 `rpm`、`revolutions`、`direction`，`angle` 为 `null` |
| `text` | hd44780 / hd44780-i2c | `{lines, on, backlight?}`（`on` = 显示开关，I2C 背板另有 `backlight`） |
| `segments` | max7219 | 该设备完整 `state`；每片带 `on`（此刻是否点亮：显示测试越过关断，关断不亮，与 `segments` 同源），原始的 `shutdown` / `test` 也在 |
| `segments` | tm1637 | `{on, brightness, pulse, segments, glyphs, colon? \| dots?, text}`（§12）；`segments` 是显存原值，显示开关不改写它，以 `on` 为准 |
| `pixels` | ws2812 | `{pixels: [[r,g,b]…], frames}` |
| `refresh` | ssd1680 | `{refreshes, bw: <frame>, red: <frame>}`：面板此刻的样子（0x21 的 RAM 反相 / 置零已在刷新时落进内容；电子纸没有显示开关，休眠与掉电不擦面板） |
| `audio` | speaker、i2s-amp | `{rate, samples, pcm16le}`（16 位小端 PCM，base64；静音块不发；`i2s-amp` 的 `chip: 'max98357a'` 关断或开机时间内不发） |
| `press` / `release` | button | `{presses}` |
| `read` | dht / scd40 / scd41 | DHT 开始响应一次固件请求时发 `{temperature, humidity, reads}`，被库缓存的后续 getter 不另发。SCD4x 已有测量结果被请求读出时发 `{co2, temperature, humidity, reads}`，内部转换与状态轮询不另发。受控时钟下可以用 `us` 计算固件读数间隔。 |
| `read` | sht3x / bh1750 / sht4x / sht2x / htu21d / sgp40 | 读出一次测量：sht3x、sht4x `{temperature, humidity, reads}`（读头被应答时），bh1750 `{lux, raw, mode, mtreg, reads}`（读满两字节时），sht2x、htu21d `{what, temperature, humidity, raw, reads}`，sgp40 `{sraw, reads}`；描述文件设备的事件由描述文件声明（§13） |
| `write` / `transaction` | i2c-regs / i2c-monitor | 寄存器写 `{register, value}` / 一次总线事务 |
| `transaction` | spi-monitor | 一次 CS 事务（CS 释放时发），形状同 `state.last`（§15） |
| `capture` / `command` | vc0706 | `{bytes, captures}` / `{command, args}` |
| `station` / `dns` / `http` / `udp` / `ntp` / `tls` / `connections` / `request` | wifi-ap | 虚拟局域网活动（字段同 `state` 里对应的条目；request 对应 requests，§16.1） |
| `mqtt-connect` / `mqtt-publish` / `mqtt-deliver` / `mqtt-subscribe` / `mqtt-unsubscribe` / `mqtt-disconnect` / `mqtt-violation` | wifi-ap | 虚拟 broker 的活动（声明了 `mqtt` 时，§16.1）：前三个与 `state.mqtt.connects` / `published` / `delivered` 的条目同形；`mqtt-subscribe` `{clientId, filters: [{filter, requested, qos}]}`（`qos` null = 0x80 失败），`mqtt-unsubscribe` `{clientId, filters}`，`mqtt-disconnect` `{clientId, reason, detail?}`，`mqtt-violation` 同 `state.mqtt.violations` |
| `mqtt-disconnect-action` | wifi-ap | 一次断线激励的结果 `{clientId: string \| null, disconnected}`。`null` 指全部在线客户端，`disconnected: 0` 指当时没有匹配的连接。 |
| `advertising` / `connected` / `discovered` / `read` / `written` / `subscribed` / `notification` / `att-error` / `disconnected` / `connect-refused` / `error` | ble-central | 虚拟手机的 GATT 活动；`discovered` 带 `attributes`（属性表，见 §11），读写订阅与通知都带 `handle`；`disconnected` 带 `by`：`'phone'`（`disconnect` 动作）、`'firmware'`（固件发 Disconnect）、`'reset'`（控制器复位 / 冷启动） |
| `advertising` / `connected` / `mtu` / `read` / `written` / `subscribed` / `notified` / `value` / `disconnected` / `unmodeled` / `error` | ble-peripheral | 虚拟外设的 GATT 服务器活动（§16.3）：`read` / `written` / `subscribed` 是固件（中心）做的，`notified` / `value` 是场景动作的结果；`disconnected` 带 `by`（`'firmware'`、`'peripheral'`、`'power'`、`'reset'`） |
| `text` / `text-clear` / `text-shown` | `device: null` | 屏上文字（§14）：一段文字画完 / 一块绘图面清屏 / 带缓冲的面刷新到屏上 |
| `power` | `device: null` | `{on}`：MCU 关电 / 开电 |
| `i2c-address-collision` | `device: null` | `{address, write, devices}`：一个 I2C 地址头同时被多个有电、在应答的器件应答（`devices` 是它们的 id）。每个（地址, 应答者）组合只在第一次冲突时发一条，次数在结果 `warnings` 的 `driver: 'i2c-collision'` 里。冲突期间写字节所有应答者都收到、读字节是它们输出的线与（开漏总线的真实行为），固件读到的是混合值 |
| `runtime-started` | `device: null` | `{}`：引擎真正冷启动了固件（首次上电，以及关电后再开电）；宿主就绪不代表固件开跑，不打印任何东西的固件也有这一条 |
| `firmware-restart` | `device: null` | `{start, cause, reason, unexpected, panic?, wake?}`：不是上电的一次启动（ESP32 族，§18.3）；`reason` 是此刻已知的原因，新启动在 `setup()` 入口报了 `esp_reset_reason()` 之后，结果 `boot.restarts` 里的同一条可能更具体 |
| `deep-sleep` | `device: null` | `{wakeAtUs, sources, held}`：固件进了深度睡眠（§18）；`wakeAtUs` 是定时唤醒的时刻（没配定时为 `null`） |
| `light-sleep` | `device: null` | `{wakeAtUs, sources, native, unsupported?}`：固件调用了 `esp_light_sleep_start()`（§18.5）；`native: false` 时带 `unsupported`，运行随即以 `'light-sleep-unsupported'` 结束 |
| `sleep-skip` | `device: null` | `{fromUs, toUs, wake, light?}`：这段睡眠 CPU 一条指令也没执行，虚拟时钟按事件推进到唤醒时刻；`wake` 是唤醒源（`{source: 'timer'}`、`{source: 'gpio', pins: ['GPIO2']}` …）；浅睡返回时 `light: true`（浅睡不复位，之后没有 `firmware-restart`） |

仿真结束时每个设备（与 `observe` 的每只引脚）再发布一次当前内容（内容没变则不发）。周期信号停下时不会再有边沿，
`light` / `position` / `pin` 在信号还在跑时按 33 ms 回看，停下后发出最终的稳态。

显示类 `frame` 的面板开关（与该设备 `state` 同源；只有开关变化、显存没变也会发新帧）：

| 设备 | 字段 |
| --- | --- |
| ssd1306 / sh1106（I2C、SPI） | `on`（0xAE/0xAF）、`inverted`（0xA6/0xA7）、`allOn`（0xA4/0xA5） |
| st7789 / ili9341 | `on` = 显示开（DISPON）且不在休眠（SLPOUT 之后），`sleep`、`inverted`（INVON/INVOFF） |

### 9.1 `unmodeled` 与 `ignored`：两种“没执行”的区别

- `unmodeled`（设备 `state.unmodeled` 计数，同时发事件 `unmodeled {reason, …}`）：固件用到了模型给不出真实结果的东西——命令码不在模型依据的手册命令表里、
  寄存器地址不在手册寄存器表里（保留地址）、本型号手册没列的命令、手册没定义而模型也没实现的模式或参数组合。手册只给上限的执行/忙时间（如 SCD4x 表 9“Max. command duration”、SHT4x tSR、SHT2x 软复位“less than 15 ms”）之内来的读头或新命令也算：手册没写真片此刻怎么回应，模型按“已完成”处理（真片不慢于上限），事件另带 `atUs`（距那条命令多少 µs）与 `maxUs`（手册上限），宿主据此知道固件依赖的是真片比上限快。设备此时的反应（通常是不执行、不应答）按设备文件头写明的取舍，
  **不是真片的证据**：计数非零就说明这次结果里与之相关的部分没有依据，宿主不应据此判断固件对错。事件的 `reason` 是英文短句，另带 `command` / `register` 等定位字段。
- `ignored`（以及各模型更具体的 `rejected`、`crcErrors`、`badFrames`）：命令或寄存器是模型认识的，但按手册（或文件头写明的规则）这一次不受理——忙窗口内的命令、写只读寄存器、
  参数没收齐、校验错、手册定义了反应的未知命令（如 SHT3x 状态字的“上一条命令未处理”位）。这是模型复现的行为，不是缺口。
- 每个会计 `unmodeled` 的设备都在 `state` 里给出 `unmodeled`；描述文件设备（§13）的状态投影没写这一项时自动补上。

## 10. 其他 API 速查

| 函数 | 要点 |
| --- | --- |
| `build(ctx, {sketch, fqbn, platformVersion?, buildDir?, outputDir?, libraries?, properties?, clean?, data?, variant?, signal?})` | 结果含 `artifacts`、`size`、`timings`、`libraries`、`platform`、构建身份 `identity`（§4.1）；给了 `data` 时含 `data`（§11）；运行中发 `phase` / `units` 事件（§2.1），`variant`（`'device'` 缺省 \| `'sim'`）只是事件标签 |
| `upload(ctx, {sketch, fqbn, port, inputDir?, buildDir?, platformVersion?, verify?, data?, dataOnly?, signal?})` | 结果 `{port, tool, command, stdout, stderr, droppedBytes?, data?, virtual?}`；`stdout` / `stderr`（0.3.1 起）是烧录工具的完整输出，见下。`data` 时固件之后把镜像写到数据分区（§11） |
| `prepare(ctx, {fqbn, platformVersion?, build?, signal?})` | 预装烧录与串口工具，之后离线可烧；`build: true` 连同编译配方引用的工具（与 `build` 同一组 `recipe.*` 键，不编译），之后离线可编译，结果多 `buildTools`。开装前发 `plan` 事件 `{items: [{name, fileName, size}], bytes, complete}`：平台未装时先报平台归档（`complete: false`），工具解析完再报完整清单（`complete: true`）；`items[].fileName` 与随后 `progress` 事件的 `label` 相同，宿主可据此汇总整体进度。全部已装时清单为空、不下载 |
| `monitor(ctx, {port, baud?, timeout?, until?, signal?, onData?, input?})` | `onData(chunk)` 实时回调；`input` 是可读流，转发到端口 |
| `ports(ctx)` / `list(ctx)` / `doctor(ctx)` / `gc(ctx, {all?, scope?})` | `gc` 缺省另把目标文件 / 发现缓存淘汰到容量上限（§2），`all` 清空 core、目标文件、发现缓存与下载；`scope: 'build'` 只清构建目录、目标文件与发现缓存（§2），不碰下载、平台、工具、库与 core 缓存 |
| `update(ctx)` / `search(ctx, text)` | 索引经 `ctx.fetch` 下载 |
| `prepareSimulation(ctx, {sketch, fqbn, wired?, platformVersion?, buildDir?, libraries?, properties?, data?, deviceBuild?, signal?})` | 只构建：返回可反复交给 `simulate({artifact})` 的仿真产物（§4.2）；给了 `deviceBuild` 且构建身份相同就采用它、不编译 |
| `simulationBuildPlan(ctx, {fqbn, wired?, platformVersion?, signal?})` | 不构建：`{fqbn, wired, sameAsDevice}`，仿真构建是否就是设备构建（§4.2） |
| `simDevices({descriptor?})` | 设备类型、可注入参数、可观测状态和能力的纯数据目录（§19）；无须安装或运行引擎 |
| `simPinObservations()` | MCU 引脚可断言状态的纯数据目录（§19）；无须指定板卡或运行引擎 |
| `simDescriptors()` | 内置描述文件（type → 纯数据副本，§13） |
| `simDriverBypasses()` | ESP32 族链接审计里绕开固件替身的驱动（纯数据，§19.1）；无须指定板卡或读 ELF |
| `simCapabilities(ctx, {fqbn, platformVersion?, signal?})` | 不编译、不运行、不联网下载，只读本地已安装平台（平台未装报 `PLATFORM_NOT_INSTALLED`）：`{fqbn, mcu, engine, reason?, clock, circuit: {supported, code?, reason?}, capabilities, deviceTypes, eeprom: {size} \| null, lifecycle, random}`（`lifecycle` 见 §1，`random` 见 §17）；没有仿真器时 `engine: null`、`clock: null`；`capabilities` / `deviceTypes` 与 simulate 建端口用的是同一张表 |

错误一律是 `IterError`：`{code, message, fix?, details?, exit}`；`code` 稳定，可据此映射原因码。

外部工具（编译器、链接器、CMake、镜像工具、OpenOCD、QEMU、Renode、tar）失败时（0.3.1 起）：

- `message` 末尾是工具输出里的第一条报错，同一句在 `details.firstError`。根因通常在最前面，后面多是连带错误。
- `details.stdout` / `details.stderr`（OpenOCD 与 Renode 会话是 `details.log`）是完整输出，不再截成最后 8000 字；宿主要缩短显示时从 `firstError` 开始，不要只取末尾。
- `details.logPath` 是同一份完整输出的文件（`<ITERB_HOME>/logs/`，保留 7 天）；写不进去时没有 `logPath`，原因在 `details.logError`。
- 单个工具输出超过 16 MiB 时，之后的部分不保留，`details.droppedBytes` 是少了多少字节。

烧录（0.3.1 起）：

- 成功的结果也带 `stdout` / `stderr`，完整、不剪（超过 16 MiB 时 `droppedBytes` 说明少了多少）。成功不等于没有话要说：esptool 认不出芯片时只打印 `WARNING: This chip doesn't appear to be …` 然后照常写入，宿主要让用户看到，就读这两个字段。带 `data` 时固件那次在顶层，镜像那次在 `data.stdout` / `data.stderr`；`dataOnly` 时两处相同。
- 退出码不可信的工具另行判定，仍报 `UPLOAD_FAILED`：esp8266 核心 3.1.0 – 3.1.2 的 `upload.py` 会吞掉 esptool 的异常并退出 0（接错芯片、端口打不开都算“成功”），iterb 执行它时记下 esptool 抛过的异常；`adafruit-nrfutil`（nRF52）失败也退出 0，以它自己的 `Failed to upgrade target. Error is: …` 为准。
- `UPLOAD_FAILED` 的 `message` 末尾是工具的原话，同一句在 `details.firstError`。

编译、链接、CMake 与数据镜像没有时限，要停就 abort `signal`；烧录工具保留 15 分钟时限。

板卡索引：平台 / 工具在已取到的索引里查不到、而有配置的索引从未取到（本机没有缓存）时，同一次调用里只补取这些索引一次再查。仍查不到且仍有索引没取到 → `INDEX_UNAVAILABLE`（`details: {subject, failed: [{url, error}]}`，是网络 / 代理问题，不是板卡不存在）；索引齐全仍查不到才是 `PLATFORM_UNKNOWN` / `TOOL_UNKNOWN`。宿主的下一次调用会再补取，网络恢复后自愈。

## 11. 文件系统镜像：`data`

`build` / `upload` / `simulate` 都接受 `data`，把一个目录做成板卡数据分区上的 LittleFS / SPIFFS 镜像，与 Arduino IDE 的 LittleFS / SPIFFS 上传插件同语义（同一个 mklittlefs / mkspiffs、同样的 `-c -p -b -s` 参数）。

```js
data: true                                  // = { dir: '<sketch>/data', filesystem: 'littlefs' }
data: { dir: '/abs/project/data', filesystem: 'littlefs' | 'spiffs', partition: 'spiffs' /* 可选：分区标签 */ }
```

**build** 额外产出 artifact `data.<fs>.bin`（位于 `<buildDir>/data/`，`outputDir` 时一并导出），结果多一个 `data` 段：

```js
r.data = {
  filesystem: 'littlefs',
  dir: '/abs/project/data',
  image: '<buildDir>/data/data.littlefs.bin',    // 长度 = 分区大小
  partition: { offset: 0x290000, size: 0x160000, label: 'spiffs', source: 'partition-table' }, // ESP8266：label null，source 'boards.txt'
  geometry: { page: 256, block: 4096 },
  files: 3, bytes: 5033,                          // 文件数、文件字节总和
  imageSha256: '…',
  tool: 'esp32:mklittlefs@4.0.2-db0513a',         // 实际生成镜像的平台工具
};
```

**upload**：`upload(ctx, {sketch, fqbn, port, data, dataOnly?})`。先按平台上传配方烧固件，再用同一条配方（端口、波特率、复位方式、flash 参数照旧，擦除选项置空）把 write_flash 的地址/文件对换成 `partition.offset` + 镜像烧一次；`dataOnly: true` 只烧镜像。结果多 `data`（同上，另含 `command` 与这一次写入的 `stdout` / `stderr`）。`inputDir` 时镜像按 inputDir 里的分区表现做，`data: true` 需要同时给 `sketch`。`virtual` 不能带 `data`。

**simulate**：esp-emu（ESP32-C3/C5/C6/H2/P4/S3）与 Espressif QEMU（经典 ESP32）装的是整片 Flash，镜像叠到分区偏移（`<buildDir>/data/flash.bin`，`firmware.image` 指向它），固件 `LittleFS.begin()` 读到的就是 `data/`；结果带 `data`。其余引擎 `SIM_DATA_UNSUPPORTED`。

分区与几何只来自平台数据，不按板名猜：

| 平台 | 分区 | 页 / 块 | 名字上限 |
| --- | --- | --- | --- |
| ESP32 族 | 本次编译的 `<project>.partitions.bin`：data 分区，LittleFS 认 spiffs(0x82) / littlefs(0x83) 子类型，SPIFFS 认 0x82；多于一个时用 `partition` 指定 | 页：SDK `sdkconfig` 的 `CONFIG_LITTLEFS_PAGE_SIZE` / `CONFIG_SPIFFS_PAGE_SIZE`；块：SDK 头文件 `SPI_FLASH_SEC_SIZE` | `CONFIG_LITTLEFS_OBJ_NAME_LEN`（每级名字）/ `CONFIG_SPIFFS_OBJ_NAME_LEN`（整条路径），可用 = 值 − 1 |
| ESP8266 | `boards.txt` 当前 Flash Size 菜单的 `build.spiffs_start` / `build.spiffs_end` | `build.spiffs_pagesize` / `build.spiffs_blocksize` | LittleFS 库 `LFS_NAME_MAX` / 核心 `spiffs_config.h` 的 `SPIFFS_OBJ_NAME_LEN` |

镜像工具是平台 `toolsDependencies` 里的 `mklittlefs` / `mkspiffs`，与其他工具一样按需下载、校验 sha256。源目录只收普通文件与目录；`.DS_Store` 文件与 `.git` 目录跳过（与 mklittlefs 默认一致）；镜像由校验过的快照暂存副本生成（保留 mtime）。

错误码（`details` 里都有可直接展示的字段）：

| code | 何时 | details |
| --- | --- | --- |
| `DATA_STORAGE_UNSUPPORTED` | 板卡平台没有该文件系统的镜像工具 / 布局 / 参数，或 `filesystem: 'fat'` | `filesystem`、`tools` 或 `looked` |
| `DATA_DIR_MISSING` | 目录不存在或不是目录 | `dir` |
| `DATA_SOURCE_INVALID` | 符号链接或联接（含目录本身）、特殊文件、解析后越出目录、名字含控制字符或反斜杠 | `reason`（`link` / `special-file` / `outside` / `name-characters`）、`path` |
| `DATA_PATH_TOO_LONG` | 名字或路径超过目标文件系统上限，或整条路径超过 255 字节 | `path`、`bytes`、`limit`、`scope`（`name` / `path`）、`filesystem` |
| `DATA_PARTITION_MISSING` | 分区表里没有相容的 data 分区；ESP8266 选了无 FS 的 Flash Size（如 `eesz=4M`） | `filesystem`、`partitions` |
| `DATA_PARTITION_AMBIGUOUS` | 相容分区多于一个且没给 `partition` | `partitions` |
| `DATA_PARTITION_INVALID` | 分区表损坏，或区域与页/块不对齐、超出 flash 大小 | 区域与几何 |
| `DATA_IMAGE_TOO_LARGE` | 文件总字节超过分区，或工具报文件系统已满 | `bytes`、`partitionSize`、`filesystem` |
| `DATA_IMAGE_FAILED` / `DATA_TOOL_BROKEN` | 镜像工具失败 / 安装不完整 | `command`、`firstError`、`stdout`、`stderr`、`logPath` |
| `DATA_UPLOAD_UNSUPPORTED` | 上传配方里没有 esptool write_flash | `command` |
| `SIM_DATA_UNSUPPORTED` | 引擎不装整片 Flash（AVR、RP2040、Renode） | `engine`、`supported` |
| `SIM_WIFI_PROVISION_UNSUPPORTED` | `provisioned` 的 `wifi-ap`，但本次构建的分区表没有 `nvs` 分区（§16.1） | `device` |

不支持清单：FAT（没有平台索引提供 mkfatfs，ESP32 FFat 还需要磨损均衡层）；RP2040 等其他平台的数据分区。ESP32-S2 / ESP8266 能编译和烧录数据分区，但没有模拟器。
## 12. 宿主常用设备要点

ESP 主机为 LEDC / MCPWM 合成连续 PWM。同一引脚的频率和分辨率不变时，当前脉冲按原宽度结束。下一周期使用最后写入的占空比。零占空比、满占空比和停机仍立即生效。舵机按实际边沿间距换算角度，仿真不按工程预期角度裁剪脉宽。

Arduino-ESP32 4.0.0 使用 IDF 6。Windows 预链接通过平台自带的 `configure_link_libs.cmd` 传入构建目录和 SDK 目录。普通编译命令仍直接启动。仿真仅在 SDK 含旧版 `driver/mcpwm.h` 时接管旧版 MCPWM。IDF 6 的新 MCPWM 驱动不在这条路径内。GPIO 唤醒按 SDK 入口记录高低电平，边沿模式不换算成电平。

| 设备 | 要点 |
| --- | --- |
| `vl53l0x` / `vl53l1x` / `vl6180x` | ST ToF，出厂 I2C 地址都是 0x29。`pins: {sda, scl}`，可选使能脚：`vl53l0x` / `vl53l1x` 为 `xshut`（模块 XSHUT），`vl6180x` 为 `gpio0`（GPIO0/CE），另有可选 `gpio1`（中断输出）。使能脚低 = 关断：不应答、易失寄存器丢失，再启动回到 0x29（VL53L0X / VL53L1X 1.2 ms、VL6180X 1 ms）；模型带模块上拉，不接或固件开漏释放时为高。改址寄存器（VL53L0X 0x8A、VL53L1X 0x0001、VL6180X 0x212）只改这一颗。多颗同址：每颗的使能脚接到各自的 MCU 引脚，网表里地址照写 0x29，固件逐颗释放并改址即可；使能脚没接的器件上电即启动，几颗同时启动在 0x29 时固件一访问就是总线冲突（§9 `i2c-address-collision`、`warnings`）。 |
| `hcsr04-uart` / `hcsr04-i2c` | RCWL-9610（V3.0 资料）类多模式超声模块的 UART 与 I2C 模式，`set {cm}`（2–400）。UART：9600（资料只有这一档），固件发 0xA0，120 ms 后回三字节；I2C：地址 0x57，写 0x01，等 120 ms 再读三字节。三字节高位在前，单位微米，测完那一刻的 `cm` 才进结果。`unmodeled` 计：0xF1（版本信息，资料没给内容）、别的命令、测量中再来的命令、没测完就读（读到 0xFF）。 |
| `quadrature-encoder` | AEDR-8300 光电正交编码器（AV02-0088EN），`pins: {a, b}`。`ppr` 是码盘每转窗条对数（手册的 N，芯片不定它，默认 75 只是场景值）。`set {rpm}` 连续转，正 = A 领先 B；`move {counts, hz}` 走 `counts` 次 A、B 状态变化（每个窗条对 4 次，不是手册的 N），`hz` 是每秒变化次数，默认 1000，多次 move 排队，走完接着按 rpm 转。`rpm × ppr / 60` 超过手册的 30 kHz 时拒绝。转轴断电照转。只有标称波形，不建模相位误差。 |
| `ir-tracker-analog` | 八路模拟循迹模块（带 IR 关闭脚），依据只有元件库转引的一句供应商说明（IR 低电平关闭，没有见到原始页面，未核实）。`pins` 全部可选：`en`（IR 脚，低电平关闭红外）、`ao1`…`ao8`。`set {ch1…ch8}` 直接给各路电压（0–5 V），不从反射率推算。`disableLevel` 只有 `low`。`darkVolts` 是关闭红外后的输出电压，资料没写，没有默认值：不给时关闭一次计一次 `unmodeled`，输出保持原值。`en` 悬空按不关闭处理（未核实）。`tracker` 事件带 `irEnabled`、`out1`…`out8`。 |
| `tf-luna` | Benewake TF-Luna 的 I2C 模式（Product Manual A05，2020-07-23），`pins: {sda, scl}`，`address` 0x08–0x77（出厂 0x10）。`set {distance, strength, temperature}`，下一次测量才进寄存器。连续模式（默认 100 Hz，只认手册的 500/n Hz）、触发模式（0x23 = 1 后写 0x24）、开关（0x25：0 关、1 开）、改地址、保存、重启、恢复出厂。强度低于门限（默认 100）时距离为 dummy_dist（默认 0）。`rawDistance` 是寄存器里的距离，没测过为 null；`fps` 停测或触发模式时为 null。`unmodeled` 计：省电与超低功耗、距离上下限（手册的单位自相矛盾）、表外频率、版本 / 序列号 / 错误码与保留寄存器。`ignored` 计连续模式里的单次触发。没有数据就绪脚。 |
| `pmw3901` | PixArt PMW3901MB 光流（V1.00 / V1.40 手册），`pins: {mosi, miso, sck, cs}`，可选 `rst`（NRESET，低有效）、`mot`（MOTION，低有效）。SPI 模式 0 或 3。`set {dx, dy, squal, motion}`：`dx`、`dy` 是还没被读走的位移，固件读 0x02 时冻结进 0x03–0x06 并清零；复位后 50 ms 才报运动。0x3A 写 0x5A 复位，0x3B 写 0xB6 关断。**突发读 0x16 不支持**：公开手册没有字节顺序，读它计 `bursts` 与 `unmodeled`，送出 0，位移不丢；固件要逐个寄存器读。串口格式、MOT 位与两个钥匙值取自同门 PAW3335DB 手册，PMW3901 的公开手册删去了这部分。`unmodeled` 还计原始图像、快门等寄存器和手册表外的调优写入。 |
| `cst816d` | 海栎创 CST816D / CST816S 电容触摸（CST816T 没有公开手册，不列）。`pins: {sda, scl}`，可选 `int`（低脉冲）、`rst`（低复位）。`touch {x, y, gesture?}`：`gesture` 为 `up` `down` `left` `right` `click` `double-click` `long-press`，由场景直接给，不从移动推算；双击要固件先置 0xEC 的 bit 0。`release` 松开。INT 脉宽 0xED（缺省 1 ms，`intPulseUs`）；0xFA 没写过时按下、移动、松开各报一次（初值手册没写，未核实），写过就按 EnTouch / EnChange / EnMotion。没有“事件标志”：手册没有定义 XposH 的高 4 位，读出 0。`chipId` 缺省 0xB6 未核实。不进待机，一直应答。`unmodeled` 计：上电或复位后 100 ms 内的访问（带 `atUs`、`maxUs`）、没给值的 ProjID / FwVersion、表外寄存器（含休眠命令）、中断测试、IRQ 软复位。 |
| `ydlidar`（`model: 'gs2'`） | EAI GS2 线激光雷达（开发手册 V1.6.1），`pins` 两根都要接：`rx`（MCU 收）、`tx`（MCU 发），921600。上电不扫描，收到 0x63 才连续发帧，每帧 160 点，都是场景的 `distance`（25–300 mm，角度补偿前的原始值，默认 150）与 `intensity`（0–127）；`angle` 只能是 0。避障模式的真实频率在 7.5–28 Hz 间随场景变，手册没给算法，模型取 7.5 Hz；沿边模式固定 10 Hz。波特率在软重启后生效。每台不同的数据要项目给：`compensation: [K0, B0, K1, B1, Bias]`（原始整数）、`identity`（3 字节版本 + 16 字节序列号）；没给就不应答并计 `unmodeled`。`unmodeled` 还计校验错、别的地址（只有单机，不级联）、扫描中除停止外的命令、OTA。 |
| `serial-servo-board` | RTrobot 串口舵机控制板（说明书 Ver 3.15），通道 1–32。`pins: {tx}`，可选 `rx`（不接时指令照样执行，主控收不到 `OK`）、`out1`..`out32`（经虚拟网接 `servo`）。`baud` 只有 4800、9600（缺省）、19200、38400、57600、115200；`zeroBased` 只能是 `false`。指令 `#<通道>P<500–2500>…T<0–9999 ms>D<0–9999 ms>\r\n`：脉宽在 T 内匀速走到目标，走完回 `OK`，再等 D 才执行下一条；`~RE` 回到上电状态。输出脚上电就按 1500 µs 发脉冲；`activeChannels` 与 `pulses` 只列收过指令的通道。未核实：脉冲周期（`frameUs` 缺省 20000）、`OK` 后面有没有换行（只发两个字母）、没走完时来的新指令是排队还是顶替（模型排队并计 `unmodeled`）。`unmodeled` 还计动作组 `G…F…`、缺 T 或 D、数值出界、没以回车换行结尾的指令。 |
| `bus-servo` | 总线舵机，`chip` 选型号：飞特 `sts3215`（缺省）`sts3032` `st3215` `scs0009` `scs15` `scs215`，Dynamixel 1.0 `ax-12a` `ax-18a` `mx-28`，2.0 `xl330`（M288）`xl430` `xm430`（W210）`xc430`（W150）；`protocol` 由型号推出，只给 `protocol` 时取该协议的缺省型号。引脚接 `tx`（要读应答再接 `rx`），或只接一根半双工线 `signal`。`baud` 须在该协议的波特率表里；`initialPosition` 按型号的刻度，缺省在中位。`voltage`（V）、`temperature`（°C）、`firmware`（Dynamixel 固件版本）不给时，固件读到这些寄存器计 `unmodeled` 并读出 0。只建模位置控制（X 系列含扩展位置模式）：梯形速度曲线，最高速取规格书的空载转速，没有负载。`unmodeled` 还计：轮式 / 速度 / PWM / 电流模式、负载与电流读数、位置偏移、影子 ID、看门狗、备份、间接寻址、快速读取、飞特 RESET 与校验错、AX / MX 扭矩关着时写目标位置；同一个没有值的寄存器每次上电只报一次。飞特写目标位置就会动，Dynamixel 要先开扭矩。 |
| `button` | `to: 'gnd' \| 'vcc'`（按下接到哪），`pull: 'none' \| 'up' \| 'down'`（模块板载上拉 / 下拉电阻，弱驱动，松开时电平由它决定；固件的输出驱动仍然优先）。没有板载电阻且固件没开内部上下拉时，松开就是浮空。按住的状态与供电无关，见下方“保持输入与供电”。 |
| `led` | `activeLow` 只决定哪个电平导通；浮空（`level: null`）两种接法都不亮。 |
| `speaker` | 无源蜂鸣器 / 扬声器（`tone()`、LEDC、PWM）。`state` 除 `frequencyHz`、`dutyPct`、PCM 计数外有“在响”的事实，都按读取时刻求值，时间窗断言（§6）逐采样点可用（`every` 缺省 1 ms，80 ms 的提示音落在窗口中间照样抓到）：<br>`active`：此刻在响——相邻两个完整周期属于同一信号（周期差不到 3 倍）即为真，多于 3 个周期没有边沿即为假（与 `frequencyHz` 非 0 同一判据；信号停下后一个孤立边沿不会让它复活）。认出周期要 3 个上升沿，所以一段声音开头的两个周期内 `active` 还是假。<br>按一段段声音的时长统计（毫秒，按引擎时钟的边沿时刻计、不取整；与 `led`、`switch-actuator` 同一个计量器与同一套名字，见下方开关执行器一节的状态表）：`onCount` 已开始的段数，`onMs` 正在响的这一段到它最近一个边沿的时长（不在响为 0），`lastOnMs` 最近一段已结束的时长（还没有为 `null`），`longestOnMs` 最长一段（含正在响的），`totalOnMs` 总时长，`lastOnAtMs` / `lastOffAtMs` 最近一段开始 / 结束的时刻，`timing` 时钟模式（`wall` 时时长只作诊断）。<br>一段从它第一个上升沿算到最后一个边沿，比 `tone()` 给的时长短不到一个信号周期（2 kHz、80 ms → 79.75）；相邻两个音的周期差到 3 倍以上算两段。例：`{device:'spk', path:'active', from:'2s', to:'2.5s', mode:'ever', equals:true}` 判“这一步响过”，`{path:'lastOnMs', at:'5s', near:[500, 2]}` 判“结束音约 500 ms”。 |
| `audio-amp` | 模拟输入功放的逻辑控制脚（固件只驱动关断 / 静音 / 模式脚，音频不经过 MCU，不产生 PCM）。`chip` 必填：`pam8403`、`pam8406`、`tpa2005d1`、`lm4871`（型号见 `chipsBy`，各芯片的引脚见 `variants.pins`）。`pins`：`sd`（关断脚：PAM8403/PAM8406 的 SHDN 与 TPA2005D1 的 SHUTDOWN 低电平关断，LM4871 的 SHUTDOWN 高电平关断）、`mute`（PAM8403/PAM8406，低电平静音）、`mode`（PAM8406，高 D 类 / 低 AB 类）。PAM 的 SHDN、MUTE 有片内上拉，不接 = 工作；TPA2005D1、LM4871 的关断脚手册没有上下拉、悬空无定义，不接线就必须 `tied: {sd: 0 | 1}`，否则 `SIM_CIRCUIT_INVALID`；接了线、固件驱动过又放开（悬空）计 `unmodeled`。`state`：`shutdown`、`muted`（无定义时 `null`）、`classMode`、`starting`、`on`（有电、不关断、不静音且过了手册启动时间：TPA2005D1 典型 9 ms，其余手册没给、出关断即算）与 `switch-actuator` 同一套时长名字；`amp` 事件发布 `on`、`shutdown`、`muted`。 |
| `i2s-amp` | I2S 功放，`pins: {bclk, ws, din}`，`bits`、`channel`（`left` / `right`）。`chip`：`generic`（缺省，收到的都出声）或 `max98357a`（MAX98357A，`chipsBy`）：可选 `sd`（SD_MODE）：低或悬空（片内 100 kΩ 下拉）关断，高选 `channel`——`channel` 是 SD_MODE 为高时板上电阻选出的声道（直接驱动 = `left`，经 RSMALL = `right`，经 RLARGE = `mix` 即 (左 + 右)/2，手册表 5/6）；`sd` 不接 = 板上把 SD_MODE 拉在 `channel` 那一档；出关断后 tON 7 ms 才出声；LRCLK 不在 8–96 kHz 计 `unmodeled`。`state`：总线事实 `samples`、`peak`、`rateHz`，出声的 `played`、`playedPeak`，`enabled`、`starting`、`receiving`（这次打开以来收到过样本）、`mode`（`shutdown` 或所选声道）。MAX98357B（左对齐、LRCLK 高为左）没有声明。 |
| `ad9833` | Analog Devices AD9833 DDS 波形发生器（Data Sheet Rev. G），三线 SPI 只写：`pins: {mosi, sck, cs}`（`cs` = FSYNC，没有 MISO），`mclkHz` 必填（板上 MCLK 振荡器频率，手册无缺省、最大 25 MHz）。16 位字：控制字（B28、HLB、FSELECT、PSELECT、RESET、SLEEP1、SLEEP12、OPBITEN、DIV2、MODE）、FREQ0/FREQ1（B28 = 1 时同址两字 LSB 再 MSB，B28 = 0 时按 HLB 改半字）、PHASE0/PHASE1。`state`：`waveform`（`sine` / `triangle` / `square` = DAC MSB / `square-half` = MSB/2，表 15）、`status`（`running` / `reset` 中点 / `held` SLEEP1 时钟停 / `dac-off` SLEEP12 关 DAC）、`outputHz`（VOUT 上的频率 = mclkHz / 2^28 × 所选 FREQ，MSB/2 再减半，不在 running 为 0）、`frequencyHz`（所选 FREQ 的频率）、`phaseDeg`、`freq`、`phase`、`control` 与各控制位；上电后没写过的寄存器为 `null`（手册：上电内容无效）。`output` 事件发布 `waveform`、`status`、`outputHz`、`phaseDeg`。保留位、保留输出、B28 半字被拆、FSYNC 在字中途拉高、SPI 模式不是 2 计 `unmodeled`。模拟幅度与 7–8 MCLK 写入延迟不建模。 |
| `mt6701` / `mt6701-ssi` | MagnTek MT6701 磁编码器（Rev.1.8）。`mt6701`：I2C，`pins: {sda, scl}`，`address` `0x06`（缺省）/ `0x46`；角度在 0x03（Angle[13:6]）与 0x04（bit7..2），按手册单字节读、先 0x03 后 0x04（读 0x03 锁存采样）；多字节连读、没先读 0x03 计 `unmodeled`。EEPROM 寄存器（0x25、0x29、0x30–0x34、0x38、0x3E–0x40）照存照读（出厂内容手册未给，没写过的读 0 计 `unmodeled`），0x09 = 0xB3、0x0A = 0x05 编程后掉电保留，之后 600 ms 内的访问计 `unmodeled`；写过 DIR / ZERO 再读角度计 `unmodeled`（手册没说它们作用于数字角度）。`mt6701-ssi`：`pins: {sck, cs, miso}`（CLK、CSN、DO），24 位帧 D13..D0 + Mg[3:0]（0 正常 / 1 太强 / 2 太弱、按键、失跟踪）+ CRC-6，硬件 SPI 模式 1/2，位翻转 CLK 空闲高。`set`：`angle`（度，码 = floor(angle / 360 × 16384)）、`field`、`push`、`trackLoss`。`state`：场景量、`code`、`eeprom`、`programs`、`unmodeled`。ABZ/UVW/PWM/模拟输出与 PUSH 脚不建模。 |
| `bme688` / `bme688-spi` | Bosch BME688（BST-BME688-DS000-03 Rev 1.3），与 `bme680` / `bme680-spi` 同一引擎、同样接线、参数与 `set`（`temperature`、`pressure`、`humidity`、`gas`，I2C `address` 0x76 / 0x77）。差异按手册：0xF0 `variant_id` = 0x01（Bosch BME68x API / Adafruit BME680 2.x 据此走 BME688 路径），`run_gas` 在 ctrl_gas_1<5>（BME680 的 <4> 不开气体转换），气体字段 0 在 0x2C/0x2D，气体电阻按 3.7 节式（与 range_switching_error 无关），`gas` 取值 1422 Ω..102.4 MΩ；强制模式建模，并行模式（mode 10）与 11 不测量、计 `unmodeled`；`gas_wait_shared` 照存。`state` 与 `bme680` 相同，另有 `unmodeled`。 |
| `wm8960` | Wolfson/Cirrus WM8960 立体声编解码器（Production Data Rev 4.2），控制口 I2C 0x1A 只写（7 位寄存器地址 + 9 位数据；读头不应答、计 `readAttempts`）。`pins: {sda, scl}`，可选 `bclk`、`ws`（DACLRC）、`din`（DACDAT）收固件的 I2S 播放数据（ESP32 族经替身，PIO/位翻转经引脚）。参数 `mclkHz`：板上 MCLK 频率（手册无缺省，SparkFun 板为 24 MHz 晶振，由宿主按 BOM 给），不给时所有频率为 `null`。`state`：`registers`（R0..R55 当前写入值）、`power`（VREF/VMID/各模块上电位）、`routing`（输入 PGA/升压、输出混音器、喇叭开关、回环）、`volume`（生效的 dB，更新位写入后才生效，静音为 `null`；`dacSoftMute`）、`interface`（`format`、`wordLength`、`master`…）、`clocking`（`sysclkHz`、`dacRateHz`、`adcRateHz`、主模式 `bclkHz`、`classDHz`、`pll`）、`audio`（`received` 总线样本数，`left`/`right` 只计可出声 DAC 路的 `{samples, peak}`，`signal`，`rateHz`）、`writes`、`ignored`、`unmodeled`。只建 I2S 从模式的播放；其他格式或主模式下收到音频、保留寄存器与保留字段取值计 `unmodeled`。ADC 录音、ALC/噪声门/3D、模拟输出电平与耳机检测不建模。 |
| `digital-sensor` | 比较器 / 阈值类数字输出模块（LM393/LM339 避障、槽型光耦、干簧、声光火焰雨滴的 DO，A3144 霍尔，74HC14 循迹）。`pins: {out}`；`chip`（`lm393` 缺省、`lm339`、`a3144` 为集电极开路，`74hc14` 为推挽，型号见 `chipsBy`）、`activeLevel`（检测到时 DO 的电平，缺省 `low`）、`pullup`（板载上拉，缺省 `true`，接在模块电源上，模块没电时一起消失；没有上拉的集电极开路输出释放时悬空，由 MCU 上下拉决定）。`set {detected}` 注入被测条件，模块没电时照样记下，有电时作用在 DO 上。`state`：`detected`、`on`（输出处在有效电平）与 `switch-actuator` 同一套时长名字（§12 开关执行器与时长）。多路板每路一台；有 AO 的模块另接一台 `analog`。 |
| `touch-key` | TTP223 电容触摸（Tontek TTP223 Ver 1.0），推挽 Q 输出。`ahlb`（模块 A 焊盘，`true` = 低有效，缺省高有效）、`tog`（模块 B 焊盘，`true` = 翻转，缺省直接）、`lowPower`（LPMB，缺省 `true`：TTP223-BA6 封装内固定低功耗）、`maxOn`（MOTB 最长输出约 100 s，缺省 `false`：BA6 固定不限）。`set {touched}`。时序按手册上限：上电 0.5 s 稳定时间内不检测；低功耗模式第一次触摸 220 ms 后才响应，之后（松开 12 s 内）快速模式 60 ms；比响应时间短的触摸不被识别；翻转模式每次识别到触摸翻转一次。 |
| `pir` | 热释电（BISS0001 板、AS312），推挽高有效。`holdMs`（最后一次触发后保持高的时间，缺省 2300 = AS312 TOH；BISS0001 Tx = 24576·R10·C6）、`blockMs`（输出回低后的封锁时间，缺省 2300 = AS312 TOL；BISS0001 Ti = 24·R9·C7）、`retrigger`（缺省 `true`）。`set {motion}`：持续的运动在可重复触发下保持输出、不可重复触发下得到 hold/block 交替的脉冲。上电预热时长手册未给，不建模。 |
| `timing-relay` | NE555 单稳态触发延时继电器板（TI SLFS022K §6.3.1）。`pins: {trigger}`（MCU 输出），`delayMs` 必填（1.1·R·C，电位器调出的值），`triggerLevel` 缺省 `low`。触发即吸合（`on`），到点时触发已撤销则释放、仍在则保持到撤销；定时内再触发不延长；悬空不算触发；断电释放。固件 `pinMode(OUTPUT)` 在 `digitalWrite(HIGH)` 之前会输出一瞬低电平，低有效的板子会被它触发（与实物一致）。没有 MCU 引脚的上电延时板不建模。 |
| `h-bridge` | `simDevices()` 的 `variants.pins` 列出各芯片的输入、输出和可不接的输入，`chipsBy` 列出每个 `chip` 取值覆盖的型号（L298P 有 `l298n` 与 `l298p-dir-pwm` 两种接法，按板上是 IN1..IN4/ENA/ENB 还是 DIR/PWM 区分）。`tied: {引脚: 0 | 1}` 声明没接 MCU、接在电源轨上的控制输入（如 STBY、nSLEEP、L293D 的使能、IBT-2 的 R_EN/L_EN 接 5 V），覆盖变体的 `optional` 缺省；同一引脚不能既接线又 tied。输出脚可选接，按真值表驱动逻辑电平（forward `(1,0)`、reverse `(0,1)`、brake 两端同轨、coast 两端高阻），边沿带输入的理想时刻；`state` 每路 `{direction, dutyPct, frequencyHz}`。输出脚经虚拟网接 `dc-motor`。 |
| `servo` | 舵机。`pins: {signal}`。缺省 `mode: 'position'`：脉宽在 `minUs`（544）..`maxUs`（2400）之间按比例给出 0..`range`（180）度，`rpm`、`revolutions`、`direction` 为 `null`。`mode: 'continuous'` 是连续旋转舵机，缺省值照 Feetech FS90R 产品规格书 V2.0：`neutralUs`（1500）± `deadbandUs`（45）停转，`maxRpm`（110，4.8 V 空载；6 V 是 130）；FS90R 的脉宽范围要给 `minUs: 700, maxUs: 2300`。脉宽大于中位为 `forward`（FS90R 是 CCW）。停止区外到满速之间按直线取值，是近似。`rpm` 带符号，`revolutions` 是带符号累计圈数；停发脉冲或断电即停转。负载与加减速不建模。 |
| `dc-motor` | 带减速箱的有刷直流电机（默认 TT 减速电机量级）。`pins: {m1?, m2?}`：接 `h-bridge` 输出脚或 `low-side-switch` 的 `drain` 的虚拟网，或直接接两只 MCU 脚；一端固定在电源轨上时那一端不接线，`tied: {m1 \| m2: 0 \| 1}`（与 `h-bridge` 同一参数）声明它的电平。每一端恰好“接线”或“tied”之一、至少一端接线，否则 `SIM_CIRCUIT_INVALID`（`simDevices()` 里 m1/m2 都在 `optionalPins`）。参数 `ratedVolts`（6）、`volts`（实际供电，6）、`noLoadRpm`（额定电压下输出轴空载转速，200）、`gearRatio`（48，只用于 `motorRpm`）、`tauMs`（驱动与制动时间常数，80）、`coastTauMs`（滑行时间常数，240）。带编码器的电机给 `encoderPpr`（单路每转脉冲数 = 手册的 CPR ÷ 4，缺省 0 = 没有编码器，这时接 `encA`/`encB` 报 `SIM_CIRCUIT_INVALID`），可选接 `encA`、`encB`：两路相差 90° 的方波，每个边沿按运动方程解出的时刻驱动，`forward` 时 A 领先（各家手册不写哪路领先，与实物相反时对调两线）；编码器缺省在电机轴上，`encoderOnOutputShaft: true` 在输出轴上；`encoderPullup: true` 表示输出只拉低、高电平由上拉给出。`encoderCounts` 是 A、B 全部边沿的带符号计数，`encoderHz` 是 A 相频率，没有编码器时为 `null`。两端电平：m1 高 m2 低 forward、反之 reverse、同电平 brake、任一端高阻 coast。**近似模型**：输出轴转速一阶逼近 ±noLoadRpm × volts/ratedVolts（制动与滑行逼近 0），边沿之间解析积分，PWM 平均成按占空比的转速；不建负载转矩、堵转电流、反电动势与启动死区。`state`：`{rpm（带符号）, motorRpm, direction: forward\|reverse\|stopped, drive: forward\|reverse\|brake\|coast, revolutions（带符号）, dutyPct, encoderCounts, encoderHz}`；转动时每 50 ms 内变化即发 `motor` 事件。断电立即停转。 |
| `pwm-fan` | 四线 PWM 风扇（Intel《4-Wire PWM Controlled Fans Specification》Rev 1.3）。`pins: {pwm, fg?}`。转速 = 占空比 × `maxRpm`（3000），按 `tauMs`（200）一阶逼近，是近似；低于 `minDutyPct`（10）停转（规范第 16 页 Type C，已在转的风扇能撑到多低没有给值）。`pwm` 有内部上拉，没有控制信号就是满速；`activeLevel: 'low'` 用于经反相驱动的板子。周期比 `tauMs` 长的信号当作开和关。频率在 21–28 kHz 以外时转速照给，每次上电计一次 `unmodeled` 并说明频率。`fg` 是开漏输出，每转 `pulsesPerRev`（2）个脉冲，要有上拉才读得到高电平。`state`：`{running, duty, rpm, spinningUp, fgHz, unmodeled}`；`spinningUp` 为真时转速还在变，等稳了再判断。发布 `fan`。 |
| `linear-actuator` | 直流推杆（Actuonix P16 数据手册，2016）。`pins: {m1, m2, pot?}`，`m1`/`m2` 接 `h-bridge` 输出脚的虚拟网或 MCU 脚。`m1` 高 `m2` 低伸出，反接缩回；两端同电平、任一端悬空或断电都停在原处。速度恒为空载速度 `speedMmPerS`（20），PWM 按占空比平均，负载不建模。到 0 和 `strokeMm`（100）两端由限位开关切断，反向仍可退回。`pot` 是电位器滑动端，电压 = 位置 ÷ 行程 × `potVref`（5），要接有 ADC 的脚；手册里电位器和限位开关是两种选配，这里两样都给。`initialMm`（0）是起始位置，不能超过行程。`state`：`{direction, positionMm, positionPct, speedMmPerS, atMinLimit, atMaxLimit}`。发布 `linear-actuator`。 |
| `pwm-esc` | 航模脉宽信号的无刷电调（《BLHeli_S manual SiLabs》Rev 16.x）。`pins: {signal, dir?}`。上电先给零油门解锁：脉宽在零点死区内连续保持 `armingMs`（100，手册没给值）；之后 `minUs`..`maxUs`（1000..2000）对应 0..1。`bidirectional: true` 时零点是 `neutralUs`（1500），以上正转、以下反转。`deadbandUs`（30，手册没给值）是零点死区。信号停下就停转，要重新解锁。解锁时给满油门会进入行程校准，不建模；250 µs 以下的脉冲是 Oneshot125 / Oneshot42 / Multishot / DShot，不建模：两种都不解锁，计 `unmodeled` 并说明。`dir` 没有公开资料，接了也不改变转向，见 `state.unverified`。`state`：`{armed, pulseUs, throttle, direction, rpm, unmodeled, unverified}`，`rpm` = 油门 × `maxRpm`（10000），反转为负，是估算。发布 `pwm-esc`。 |
| `bldc-hall-driver` | 自带换相的无刷调速驱动，外部只给速度、方向和使能。类型名是历史接口名：`chip: 'jy01'`（默认）有霍尔（JY01 V3.5 与同厂 JYQD-V7.3E2 驱动板说明），`'drv11873'` 无霍尔（TI SLWS237A）。`pins: {pwm?, dir?, en?, fg?, cw?}`，芯片没有的脚接上报 `SIM_CIRCUIT_INVALID`（jy01 没有 `cw`，drv11873 没有 `en`）。转速 = 占空比 × `maxRpm`（3000），立即到位，反转为负。没接 `pwm` 时用 `dutyPct`（动作 `set {dutyPct}`；缺省 jy01 0、drv11873 100，因为它的速度脚内部上拉、悬空就是满速）。jy01：`dir` 低反转、悬空正转，`en` 低禁止、悬空允许，PWM 1–20 kHz。drv11873：`dir`（FR）高反转、悬空正转，上电时锁存，速度脚拉低 600 µs 后才重读，PWM 7–100 kHz。频率越界转速照给，计一次 `unmodeled`。`fg` 是开漏输出，频率 = 转速 ÷ 60 × `polePairs`（4）；jy01 每转脉冲数没有资料，不驱动 `fg`、`fgHz` 为 `null`。`cw` 是成品板焊盘，没有资料，接了不起作用。`state`：`{enabled, duty, direction, rpm, fgHz, unmodeled, unverified}`。发布 `bldc-hall-driver`。 |
| `bldc-3pwm` | 三个半桥直接驱动一台无刷电机，换相由固件做。`chip`：`'ms8313'`（默认，MS8313 / DRV8313）、`'ir2104'`、`'drv8302'`、`'drv8301'`。`pins: {in1, in2, in3, in1l?, in2l?, in3l?, en?, nsleep?, nreset?, nfault?}`，芯片没有的脚接上报 `SIM_CIRCUIT_INVALID`。使能脚和 INL 有片内下拉，不接就是低：板上已接到电源轨的用 `tied: {en: 1}` 声明；ir2104 的 `en`（SD）没有悬空依据，必须接线或 `tied`。drv8302 接了三只 `in*l` 按六路，一只都不接按 M_PWM 已跳到三路，只接一部分报错。drv8301 的三路模式要经 SPI 选，不建模：不接 `in*l` 时低边不开、电机不转，计 `unmodeled`。`state`：`{enabled, dutyA, dutyB, dutyC, electricalDeg, magnitude, rpm, direction, disabledBy, pwmInputs, unmodeled}`；`electricalDeg` 是 Clarke 角（A 0°、B 120°、C 240°），没有磁场时为 `null`；`rpm` 是磁场转速 ÷ `polePairs`（7）的 100 ms 平均，反转为负，假设转子跟得上；周期短于 2.5 ms 的输入按 PWM 平均，更慢的按电平看，所以不带 PWM 的六步换相最快到每秒 400 电周期，再快计 `unmodeled`、不给转速；`disabledBy` 说出是哪只脚关断。故障、死区不建模，`nfault` 一直释放。发布 `bldc-3pwm`。 |
| `low-side-switch` | 分立低侧开关：N 沟道 MOS 管或 NPN 三极管，源极（发射极）接地、漏极（集电极）接负载。`pins: {gate, drain}`：`gate` 接主控脚（直接或经栅极电阻），`drain` 接虚拟网，再接负载（典型是一端 `tied` 在电源上的 `dc-motor`）。栅极高 = 导通、`drain` 为 0；低 = 关断——N-MOS / NPN 低侧开关高电平导通是器件物理，不是可配有效电平（P 沟道 / PNP 只能做高侧开关，不是这个器件）。参数都必填、没有缺省：`gatePull: 'down' \| 'none'`（栅极有没有对地下拉；`down` 时主控不驱动即关断，`none` 时主控不驱动则栅极悬空，`conducting: null`、不驱动 `drain`，不猜成关断）；`freewheel: 'diode' \| 'none'`（负载上有没有续流二极管：`diode` 时关断段电机电流经二极管续流、`drain` 记 1，`dc-motor` 判 brake，kHz PWM 下稳态转速 = 占空比 × 空载转速，与连续导通的实物一致；`none` 时关断 `drain` 高阻、电机滑行）。`drain` 的电平表示有没有电流回路，不是漏极电压。只建逻辑电平：栅极阈值（非逻辑电平 MOS 在 3.3 V 栅压下没完全导通）、导通电阻、开关时间、电机电气时间常数（长时间关断后续流电流已断、实物改为滑行，这里仍按 brake 衰减）、感性尖峰与发热都不建模。`state`：`{conducting（null = 栅极悬空不确定）, dutyPct, frequencyHz}`，变化时发 `low-side-switch` 事件；断电 `drain` 按关断处理。 |
| `stepper-driver` | STEP/DIR 步进电机驱动，`chip: 'a4988' \| 'drv8825' \| 'tmc2208' \| 'tmc2224' \| 'tmc2209' \| 'atd5833' \| 'tb67s109' \| 'tb6560' \| 'a3967' \| 'tb6600' \| 'lv8729'`（必填；`chips` 列出覆盖的型号，每个 `chip` 取值的型号见 `chipsBy`：A4988/HR4988、DRV8825、TMC2208/TMC2202、TMC2224/TMC2225、TMC2209/TMC2226、ATD5833、TB67S109AFTG、TB6560AHQ、A3967SLB、TB6600HG、LV8729V，各自的细分表、片内上下拉、控制脚极性与 DIR 正方向见 `STEPPER_CHIPS`；TMC 系只建独立 STEP/DIR 模式，UART 不建模；TB67S109 的 DMODE 全低、TB6600 的 M1..M3 全低或全高是待机，`state.standby` 为真；`a3967` 按 EasyDriver 小板（MS1/MS2 板上上拉，不接 = 1/8）；`lv8729` 按 A4988 脚位小板，EN 与 DIR 的极性没有公开资料核对，用到时 `state.unverified` 给出说明（其余情况为 `null`）；以下 A4988/DRV8825 的描述是其中两颗的取值）。`pins: {step, dir}` 必接，`en`、`sleep`、`reset`、`ms1..ms3`（DRV8825 的 MODE0..2）可选。只建译码逻辑（Allegro A4988 / TI DRV8825 数据手册）：使能、未睡眠、未复位时 STEP 每个上升沿按 DIR 前进一个微步（DIR 高 forward）；ENABLE 低有效（高关断），SLEEP/RESET 低有效，三者不接或悬空视为使能、唤醒、不复位；MS/MODE 片内下拉（悬空 = 0），按芯片表取细分；`tied: {引脚: 0 | 1}`（与 `h-bridge` 同一参数）声明没接 MCU、接在电源轨上的 mode 脚与控制脚（如 CNC 扩展板的 MS1..MS3 跳帽、EN 接 GND），覆盖不接时的接法，只能是该芯片有的脚，同一脚不能既接线又 tied；A4988 未定义的组合 `microsteps: null`、不计步（`undefinedMode` 给出三位电平）。`state`：`{enabled, direction, microsteps, position（本次上电以来的带符号微步）, fullSteps, steps, stepRateHz, lastStepAtMs, standby, undefinedMode, unverified}`；变化时发 `stepper` 事件。不建线圈电流、失步、负载与最小脉宽。断电清零。 |
| `uln2003-stepper` | ULN2003 达林顿阵列驱动的四相单极步进电机（28BYJ-48 一类）。`pins: {in1, in2, in3, in4}` 必接：INx 高 = 第 x 相通电（TI ULN2003A 数据手册），悬空或低 = 不通电。参数 `halfStepsPerRev`（默认 4096 = 手册 5.625°/拍 × 减速比 64；实物约 4076）、`pullInHz`（默认 600）与 `pullOutHz`（默认 1000）：Kiatronics 28BYJ-48 手册的空载牵入 / 牵出频率下限。定子磁场取通电线圈的矢量和（三相 = 中间相，对边两相或四相 = 无转矩、转子不动）。**位置只在手册能保证时确定**：一个组合保持满 1/pullInHz，或紧接确定跟上的同方向拍保持满 1/pullOutHz，转子确定到位；更短的组合（逐只写脚的中间态、超出手册频率的快拍）不据此前进或否认，记入路径，下一个确定跟上的磁场若对路径上任一可能位置都不到 180° 则收敛到唯一位置（逐只写脚的相邻两拍属此类，结果与中间态无关）；否则、或线圈在确定跟上之前被释放、或磁场反向 180°，`position` 为 `null`、`positionRange` 给出可能范围，并计 `unmodeled`（事件带范围与路径上各组合的保持微秒数）。首个确定跟上的磁场为位置 0。不建加速度限制、转矩、电流与负载。`state`：`{energized, coils（IN1..IN4 的通电串）, direction, position, positionRange, uncertain, steps（已知位置之间确定走过的拍数）, degrees, stepRateHz, lastStepAtMs, unmodeled}`；变化时发 `stepper` 事件（带 positionRange）。断电线圈全断，位置保留（机械事实）。 |
| `ld2410` | 海凌科 HLK-LD2410 人体存在雷达（《串口通信协议》V1.02；`model: 'ld2410b' \| 'ld2410c'` 按 LD2410B V1.06/V1.07 与 LD2410C V1.08 另有蓝牙 0x00A4、MAC 0x00A5（参数 `mac`）、只经蓝牙应答的 0x00A8、密码 0x00A9、分辨率 0x00AA/0x00AB（0.75 / 0.2 m，重启生效）、光感辅助 0x00AD/0x00AE（OUT 须光感条件成立，空闲极性可配，光感值是场景参数 `light`），工程帧末尾 2 字节为光感值与 OUT；底噪检测 0x000B/0x001B 计 unmodeled；`state` 另有 model、gateCm、bluetooth、aux、out）。`pins: {tx, rx}` 必接（主控侧的 TX/RX），`out` 可选（有人高、无人低）。`baud` 是模块里存着的波特率（表 6 的 9600..460800，默认 256000；UNO 的 SoftwareSerial 收不了 256000，用硬件串口或先改成低波特率）。场景参数 `movingCm`/`movingEnergy`、`stationaryCm`/`stationaryEnergy`（能量 0..100）可 `set`；每门 0.75 m，目标所在门不超过最远门且能量大于该门灵敏度才算有人，从有到无按无人持续时间保持。每 100 ms 发一帧上报（基础 0x0D 或工程 0x23），配置模式（0x00FF..0x00FE）期间不报；命令 0x0060..0x0064、0x00A0..0x00A3 按手册应答，0x00FF/0x00FE 随时可收，其余命令在配置模式外回失败 ACK，未知命令不应答；距离门、灵敏度、无人时间、波特率断电保留，工程模式断电丢失，波特率与出厂恢复在重启后生效。`state` 有 presence、targetState、上报的距离/能量、configMode、engineering、baud 与当前设置。 |
| `ld2450` | 海凌科 HLK-LD2450 / 安信可 Rd-03D 多目标轨迹雷达（LD2450 协议 V1.03）。`pins: {tx, rx}`，没有 OUT。`model: 'ld2450' \| 'rd-03d'`（分辨率 320 / 360 mm；Rd-03D 手册没有命令协议，命令一律 unmodeled），`baud`（默认 256000）。场景 `t1..t3`（在场）、`tNx`/`tNy`（mm）、`tNspeed`（cm/s）可 `set`；每 100 ms 上报 30 字节 AA FF 03 00 … 55 CC，X/Y/速度为符号-数值编码（最高位 1 = 正）。命令（须先 0x00FF）：0x0080/0x0090/0x0091 单/多目标、0x00A0..0x00A5、0x00C1/0x00C2 区域过滤（补码坐标，立即生效、断电保留）。单目标模式报第一个通过过滤的目标（手册未写，模型取舍）。`state`：各输入、targets、reported、tracking、zoneType、zones、bluetooth、configMode、baud、frames、commands、ignored、unmodeled、badFrames；发布 tracking。 |
| `rf-transmitter` | 315/433 MHz OOK 发射模块（FS1000A）。`pins: {data}`：固件驱动的 DATA 波形按 rc-switch 2.6.4 的接收规则解码（协议表 12 种、帧间隔 > 4300 µs、延时 = 间隔 / 同步长系数、容差 60 %，帧之后的间隔与之前相差不到 200 µs 才解）：普通协议 10 遍的发送解出 8 帧、反相协议 9 帧，第一遍与最后一遍与真接收端一样解不出；协议 4 的同步短于分隔限，解不出。连续同一个码合成一次发送。`state`：sends、last、transmissions（`{protocol, code, bits, pulseUs（实测脉宽）, candidates（几种协议都解得出时全部列出：5/2、7/1、12/11、9/8）, frames, startedAtMs}`）、frames、undecoded；发布 `rf`（sends、last）。 |
| `rf-receiver` | 315/433 MHz 接收模块（XD-RF-5V、RXB6）连同按 rc-switch 规则发码的遥控器。`pins: {data}`。动作 `send {code, bits?: 24, protocol?: 1（1..12）, repeats?: 10（RCSwitch 缺省）, pulse?}`：DATA 按 RCSwitch::send 的电平（最高位先、同步在后、反相协议先低后高，发完回低），排队发送。理想解调，不建模超再生接收头空闲时的噪声。`state`：sends、busy、last。 |
| `ir-transmitter` | 红外发射管（固件产生 38 kHz 载波，IRremote 4.x 在 AVR 上缺省软件载波）。`pins: {in}`：一串周期性边沿是一个载波段，缺两个载波周期即段结束；按 NEC（与 `ir-receiver` 同一时序，容差 25 % 按 IRremote 4.7.1）解出地址（扩展 16 位地址）、命令与重复码，载波频率取段内上升沿的平均周期。解不出的帧记进 `raw`（各段载波 / 空闲 µs）。`state`：presses、last、repeats、bursts、codes、raw；发布 `ir`（presses、last）。 |
| `ir-receiver` | 一体化红外接收头（VS1838B、TSOP382xx 一类）连同发 NEC 的遥控器。`pins: {out}`：空闲高、收到载波时低，理想解调，不建模接收头脉宽失真与 AGC。动作 `send {address, command, repeats?}`：address 0..0xFFFF（大于 0xFF 按扩展 NEC 发 16 位地址），command 0..0xFF，repeats 是按住期间的重复码数；时序按 NEC μPD6121G / Vishay 80071（T = 562.5 µs，帧周期 192T = 108 ms）。每次按键占满整数个帧周期，紧接着的 send 从下一个周期开始。`state` 有 presses、repeatsSent、busy、last。 |
| `mfrc522` | NXP MFRC522 13.56 MHz 读卡芯片 + 场内一张 ISO/IEC 14443 A 卡（SPI 模式 0）。`pins: {mosi, sck, cs}`，可选 `miso`（读寄存器必需）、`rst`（NRSTPD，低电平硬掉电、上升沿硬复位）、`irq`。参数 `present`（卡在场，默认 false）、`uid`（十六进制 4/7/10 字节，默认 "01020304"，首字节不能是 0x88）、`card`（mifare-classic-1k / mifare-classic-4k / mifare-ultralight，决定 ATQA 与 SAK）可 `set`，换 UID 或卡型即换一张卡；`version`（"2.0" → VersionReg 0x92，"1.0" → 0x91）。寄存器、FIFO、定时器、CRC 协处理器与卡的 14443-3 状态机见设备文件头；MIFARE Classic（1K/4K）的 MFAuthent 认证、READ 与两步 WRITE 按 MFRC522 数据手册与 MF1S50/MF1S70 建模（出厂运输配置：密钥 FF…FF、访问位 FF 07 80），值块命令、未认证的读写、多卡防冲突不建模（unmodeled）。状态：present、uid、card、version、antenna、poweredDown、cardState（off/idle/ready/active/halt）、selected、command、crypto1（Status2Reg.MFCrypto1On）、mifare（authenticated {sector, key} 或 null、auths、blockReads、blockWrites）、requests、selects、halts、transceives、unmodeled；事件另有 auth {block, key, ok}、block-write {block, data}、sector-blocked；事件 select {uid, sak}、halt、card、reset、unmodeled，发布 rfid {antenna, cardState, selects, halts}。 |
| `max6675` | Maxim MAX6675 K 型热电偶数字转换器（19-2235 Rev 3），只读 SPI。`pins: {sck, cs}`，可选 `miso`（SO；不接时固件读不到芯片），没有 MOSI。参数 `temperature`（热端温度 0..1023.75 °C，默认 25）与 `open`（热电偶开路，默认 false）可 `set`。CS 高时转换背靠背进行（每次 220 ms，手册最大值），CS 低立即停止并移出最近一次完成的结果：16 位帧 D15 = 0、D14..D3 = round(温度 / 0.25)、D2 = 开路、D1 = 0、D0 高阻（硬件 SPI 字节里按空闲电平 1 给出，位翻转时不驱动）。位翻转 SPI 下首位在 CS 下降时出、每个 SCK 时钟周期的下降沿移出下一位。上电后第一次转换完成前的读、16 个时钟之后的时钟、开路时的温度位手册没有定义：前两者不驱动 MISO，三者都计 `unmodeled` 并发事件。状态：temperature、open、raw（最近一次结果的 16 位帧）、reading {celsius, open}、converting、selected、conversions、reads、unmodeled。 |
| `max31855` | Maxim MAX31855 冷端补偿热电偶数字转换器（19-5793 Rev 5），只读 SPI。`pins: {sck, cs}`，可选 `miso`（SO），没有 MOSI。参数 `temperature`（芯片报告的热电偶温度，−2048..2047.75 °C，默认 25）、`coldJunction`（内部冷端温度 −55..125 °C，默认 25）、`open`（OC）、`shortGnd`（SCG）、`shortVcc`（SCV）可 `set`。转换一直在后台进行：上电满 tCONV_PU 200 ms 才有第一次结果，之后每 100 ms 一次（tCONV 最大值），结束时 CS 为低的那次不更新输出（手册“只在 CS 为高时更新”）。32 位帧（表 2–5）：D[31:18] 14 位补码 0.25 °C、D17 0、D16 故障、D[15:4] 12 位补码 0.0625 °C、D3 0、D2 SCV、D1 SCG、D0 OC；开路时 D31 = 0、D[30:18] 全 1。位翻转 SPI 下 CPHA 0 逐位驱动 SO。tCONV_PU 之前的读、32 个时钟之后的时钟不驱动 MISO，SCG/SCV 时的温度位手册未定义（给注入值），三者计 `unmodeled`。状态：各输入、raw（最近结果的 32 位帧）、reading {celsius, fault, internal, oc, scg, scv}、selected、conversions、reads、unmodeled。 |
| `pn532` | NXP PN532 NFC 控制器 + 场内一张 ISO/IEC 14443 A 卡（只建模 I2C 接口，地址 0x24）。`pins: {sda, scl}`，可选 `irq`（P70_IRQ，有待取帧时低）、`rst`（RSTPDN，低电平掉电、上升沿复位）。参数 `present`、`uid`、`card` 与 `mfrc522` 同一规格（同一张卡的实现）可 `set`。主机帧、ACK/NACK/语法错误帧、状态字节、GetFirmwareVersion（V1.6）、SAMConfiguration、RFConfiguration、InListPassiveTarget（MaxTg 1、106 kbps Type A）按 UM0701-02 建模，取舍见设备文件头；InDataExchange 对 MIFARE Classic 目标建模（认证 60h/61h、读 30h、写 A0h；Status 0x00、0x01 超时 51.2 ms、0x14 认证错误、0x27 未知目标，数据个数不对回语法错误帧）；卡回 NAK、Ultralight 写、值块命令、其余命令、MaxTg 2、其它速率与有限次重试用完时回 NbTg = 0 的时刻不建模（unmodeled，命令不应答）。状态：present、uid、card、antenna、ready、poweredDown、cardState、samMode（lowVbat/normal）、crypto1、mifare（同 mfrc522）、commands、requests、selects、halts、errors、unmodeled；事件 command、select、card、error、linkError、reset、unmodeled，发布 rfid {antenna, cardState, selects, halts}。 |
| `ssd1315`、`ssd1309`（及 `-spi`） | 单色 OLED，与 `ssd1306` 同一个模型、各自一份命令表（SSD1315 Rev 1.1 Appendix IV、SSD1309 Rev 1.1 §9）：SSD1315 多 ADh（IREF）、23h（淡出/闪烁）、D6h（放大）、2Ch/2Dh（内容滚动），29h/2Ah 七个参数；SSD1309 没有 8Dh（外接 VCC），多 DCh（GPIO）与 FDh（命令锁：锁住时只受理 FDh），滚动命令都是七个参数、列地址 8 位。三款 SSD13xx 的表外操作码与不渲染的效果（2Fh 连续滚动、淡出/闪烁、放大、内容滚动）计 `state.unmodeled` 并发 `unmodeled {command, reason}`，下一个字节照常按命令解码（Adafruit_SSD1306 驱动 SSD1309 时的 8Dh 14h 就是这样：报一次 unmodeled，14h 当列地址命令）。显存固定 128 列，面板是其中一个窗口：`xOffset` 是 A1 时面板最左列对应的 RAM 列（0.42" 72x40 = 28、0.49" 64x32 = 32，U8g2 对应驱动的列偏移），`width + xOffset` 超过 128 在加载时报 `SIM_CIRCUIT_INVALID`。`ssd1306` 与 `sh1106` 同样有 `xOffset`（缺省 0 / 2）。 |
| `tcs34725` | TAOS/ams TCS3472 颜色光数字转换器（TAOS135 Aug 2012）。`part`：TCS34725（缺省）/ TCS34727 在 0x29，TCS34721 / TCS34723 在 0x39，ID 0x44 / 0x4D。可选 `int`（开漏低有效，模组上拉）。物理量 `clear`、`red`、`green`、`blue` 是“1× 增益下每 2.4 ms 积分步的计数”，可 `set`；计数 = 输入 × 增益（1/4/16/60）× 积分步数，钳在 min(65535, (256 − ATIME) × 1024)。命令字节 TYPE 00 的读在数据块 0x14..0x1A 内每字节前进一格、止于 0x1B，数据块以外与全部写入保持重复字节，从 0x1B 继续读计 unmodeled。**此处与 TAOS135 表 4 字面不一致（表 4 写 TYPE 00 每次访问同一寄存器），依据为主流库在真机上的使用情况，尚未用实物核实**：Adafruit TCS34725 1.4.4 `Adafruit_TCS34725.cpp` 的 `read16()`（第 72–77 行，`getRawData()` 第 207–210 行调用）、hideakitai TCS34725 0.1.2 `TCS34725.h` 的 `update()`（第 224–232 行，从 0x14 连读 8 字节）、DFRobot_TCS34725 1.0.0 `DFRobot_TCS34725.cpp` 的 `readReg()`/`readRegword()`（第 193–215 行，第 73–76 行调用） 都以 0x80 | reg 连读数据寄存器。0xA0（自动递增）照手册。状态：`data {clear, red, green, blue}`、`status`、`avalid`、`aint`、`interrupt`、`phase`（sleep/idle/warmup/wait/init/integrating）、`cycles`、`unmodeled`；事件 `rgbc`、`unmodeled`。 |
| `as5600` | ams AS5600 磁编码器（I2C 0x36，DS [v1-06]）。物理量 `angle`（度，按 DIR 接地的顺时针方向）、`field`（mT，低于 8 mT 时 MD = 0）、`agc`（0 = 最小增益溢出 MH，`supply` 5V 时 255 / 3.3V 时 128 = 最大增益溢出 ML）、`magnitude` 可 `set`。RAW ANGLE = floor(angle / 360 × 4096)；ANGLE 按 ZPOS 与 MPOS（或 MANG）缩放，排除区间在中点分界；HYST；低功耗模式按 5/20/100 ms 轮询刷新。无效字地址与写到无效地址的数据 NACK；RAW ANGLE / ANGLE / MAGNITUDE 从高字节开始读时指针不前进。BURN 不持久化、WD、无磁铁时读角度、范围不大于 18° 计 unmodeled。状态：`rawAngle`、`outAngle`、`zpos`、`mpos`、`mang`、`conf`、`powerMode`、`md`、`ml`、`mh`、`zmco`、`burns`、`unmodeled`。 |
| `bmp388` | Bosch BMP388 气压温度（I2C，`address` 0x76 / 0x77 缺省 0x77；BST-BMP388-DS001-07 Rev 1.7）。物理量 `temperature`（°C）、`pressure`（hPa）可 `set`；可选 `int`（INT_CTRL 决定推挽/开漏、极性、锁存）。强制模式测一次回睡眠，正常模式按 ODR；时长按 §3.9.2；原始码在 16 + osr 位（开 IIR 为 24 位）码格上反解附录 9 的浮点补偿式，主机补偿后误差不超过半个码格。0x30 读出 Bosch 派生驱动核对的校准 CRC-8（来自驱动而非手册）。FIFO、extmode、表外命令计 unmodeled；只建模 I2C。状态：`mode`、`pressEnabled`、`tempEnabled`、`osrP`、`osrT`、`odrSel`、`iir`、`measuring`、`interrupt`、`rawTemperature`、`rawPressure`、`conversions`、`unmodeled`；事件 `measure`。BME688 与 `bme680` 寄存器不兼容（variant_id、run_gas 位、气体数据地址与换算式、并行模式），用 `bme688` / `bme688-spi`。 |
| `ens160` | ScioSense ENS160 空气质量（I2C，`address` 0x52 / 0x53 缺省 0x53；Datasheet Version 1.3）。物理量 `aqi`（1..5）、`tvoc`（ppb）、`eco2`（ppm）是芯片算法的输出，可 `set`；STANDARD 模式每 `periodMs`（缺省 1000，手册未给，模组假设）写入数据寄存器并置 NEWDAT，可选 `int`（INTn，CONFIG 决定极性与推挽）。有效性标志：上电后 3 分钟为 1；`conditioned: false` 时本次上电第 1 小时为 2；`uptimeS` 是仿真开始时已上电的秒数。GET_APPVER 把 `appVersion`（缺省 "5.4.6"）放进 GPR_READ4..6；DATA_MISR 按手册多项式随读更新。表外 OPMODE（置 STATER）、表外命令、DEEP SLEEP 下的写入计 unmodeled。状态：`mode`、`validity`、`status`、`newData`、`newGpr`、`error`、`interrupt`、`updates`、`misr`、`unmodeled`；事件 `air`。 |
| `paj7620` | PixArt PAJ7620U2 手势（I2C，`address` 缺省 0x73，手册列出的 8 个从机地址之一；Product Datasheet Version 1.5）。上电 700 µs 内不应答也不唤醒；第一次被寻址发起唤醒但这次不应答，之后应答（RevEng PAJ7620 的 begin() 两次选 bank 就是为此）；手册要求主机唤醒后等 T2 > 400 µs、没给 T2 内的芯片行为，T2 内的访问照常服务并计 unmodeled（RevEng 1.5.0 的 begin() 约 50 µs 后就访问，会报这一条）；SW_Suspend_EnL 写 0 挂起，需重新唤醒。动作 `gesture {name}`，`name` ∈ up/down/left/right/forward/backward/clockwise/counterclockwise/wave（其它名字在调度前报 `SIM_CIRCUIT_INVALID`）：下一个 120 Hz 更新时，在已唤醒、bank 1 的 0x72 位 0 使能且对应 R_Int_En 位为 1 时置 IntFlag_1（0x43，§7.4 位序：上、下、左、右、前、后、顺、逆）或 IntFlag_2（0x44 位 0 挥手），读出自动清；可选 `int`（开漏，IntFlagInv 决定极性）。手势识别算法、接近/光标模式、WaveCount 不建模；未使能或挂起时的手势计 unmodeled。状态：`state`（sleep/waking/awake/suspended/off）、`bank`、`enabled`、`flags1`、`flags2`、`interrupt`、`lastGesture`、`gestures`、`nacked`、`unmodeled`；事件 `gesture`。 |
| `dfplayer-mini` / `yx5300` | DFRobot DFPlayer Mini 串口 MP3 模块（9600 8N1；`yx5300` 是 Catalex Serial MP3 的 YX5300-24SS，同一模型：另收 8 字节无校验和帧，0x3F 在 500 ms 内，曲目号 0 回错误 8，0x22 带音量播放，手册矛盾的 0x17 与 0x21/0x28 计 unmodeled）。`pins: {tx, rx}`（主控视角），可选 `busy`（播放时低）。参数 `tracks`（TF 卡根目录文件数，默认 10）、`trackMs`（每首时长，默认 3000）可 `set`；`initMs` 上电/复位初始化时长（默认 1500 ms）。帧、校验和、ACK、错误码与播完上报按 DFRobotDFPlayerMini 1.0.6 与真机取舍（见设备文件头）；不输出声音。状态：initializing、status（stopped/playing/paused）、playing、paused、sleeping、track、volume、eq、loopAll、singleLoop、dacEnabled、finished、commands、acks、errors、badFrames、unmodeled。 |

`h-bridge` 的 `ta6586` 对应 RZ 单桥的 `fi/bi` 和 `fo/bo`，双低时高阻，双高时低轨制动。`l293d` 的两组 `12en/34en` 各自控制一对输出；使用的每组都须显式接使能。使能为低时高阻，为高时输出跟随输入，包括双高制动。`l9110s-hgsemi` 和 `l9110s-umw` 均用 `ia/ib` 和 `oa/ob`，但 HGSEMI 双低时高阻、双高时低轨制动，UMW 双低、双高分别为低轨、高轨制动。裸 `l9110s` 不指定厂商，电路不接受它。既有 `tb6612fng`、`l298n`、`drv8833` 的制动输出仍取低轨。

`at8236`（a、b 两路，各一颗 AT8236）、`tc1508a`（TC1508A 与 TC1508S 同一张表）、`mx1919`、`hg7881`（两颗 HG7881C）都是双低高阻、双高低轨制动。`l6201p`（L6201、L6201PS）和 `eg2104`（两颗半桥驱动加四只 MOS）的两端各跟随自己的输入，双低低轨制动、双高高轨制动，使能低时全部关断；L6201 手册没有 ENABLE 悬空时的取值，`en` 必须接线或 `tied`，EG2104 的 `sd` 片内下拉，不接就是关断，板上接高时用 `tied: {sd: 1}`。`discrete-hbridge-2ch`、`discrete-hbridge-en-2ch` 是没有驱动芯片的分立 MOS 板，`chips` 为空，真值表来自商品页；后者 00 制动、11 浮空，与 ENA 无关。`variants.pins` 里带 `unverified` 的变体有一部分行为没有公开资料核对，文字说明是哪一部分。电流限制、死区、睡眠唤醒延时与故障输出都不建模。BTN7971B 双半桥板、带输入反相器的 EG2104 板和单路两输入分立板没有拿到真值表或极性资料，不提供。
| `jq-dy-player` | JQ8400/JQ8900 与 DY-SV5W/DY-HV20T 串口语音模块（AA CMD LEN DATA SM，9600）。`pins: {tx, rx}`，可选 `busy`；`busyActive` 缺省 `'high'`（JQ 手册播放时高；DY 手册自相矛盾，DY 模块须按实物给）。卡内容 `tracks`、`trackMs` 可 `set`。模块从不主动发：只有查询（01 状态、09/0A 盘、0C 总数、0D 当前）有应答；上电音量 20、模式 02 单曲停止；模式 00/01/02/07 建模，随机/目录/插播/路径/A-B/时间类命令与越界值计 unmodeled。`state`：status、track、volume、mode、eq、finished、commands、badFrames、ignored、unmodeled；发布 player。 |
| `trigger-player` | IO 触发语音模块。DY-SV5W 的 `select: 'independent' \| 'combination'` 要求 io0，可选 io1..io7，低有效且内部上拉。前者一脚一曲，后者按 IO7..IO0 取反选曲。`trigger: 'key' \| 'level'` 区分松开后播完与立即停。九路板的 `select: 'fixed-nine'` 只模拟一键一曲、电平触发可打断档，要求 `trigger: 'key'`，至少接 io0..io8 任一路，S1..S9 分别对应第 1..9 曲。按版本指定 `activeLevel: 'high' \| 'low'`，不设偏置。按住循环，新键打断，释放后播完。`busyActive` 必填，未证实输出时传 `none` 且不接 busy。消抖参数 `debounceMs` 默认 20。卡上没有的曲目计 unmodeled。状态包含 inputs、status、track、triggers、finished、unmodeled。发布 player。 |
| `syn6288` | 宇音天下 SYN6288 中文 TTS（FD 长度 命令 参数 文本 XOR，9600）。`pins: {tx, rx}`，可选 `busy`（高 = 忙）。回传 0x4A（上电，`initMs` 后）、0x41、0x45、0x4E/0x4F（0x21 查询；合成结束自动 0x4F）。文本按帧声明的编码（GB2312/GBK/BIG5/UNICODE）解码进 `text`，去掉 [..] 标记为 `spoken`，[v][m][t][d] 改 volume/music/speed；朗读时长 = `charMs` × 字数（手册未给，缺省 250 ms/字是模型取舍，时序断言没有依据）；帧内间隔 > 8 ms 丢半帧；0x88 掉电后的唤醒不建模（unmodeled）。`state` 另有 encoding、backgroundMusic、baud、texts、utterances、frames、badFrames、unmodeled；发布 tts。 |
| `winsen-gas` | 炜盛 9 字节串口气体模组族。`pins: {tx, rx}`；`model` 必填：`ze08-ch2o`（ppb，问答回 µg/m³ 与 ppb）、`ze07-co`（ppm ×0.1）、`ze25-o3`（ZE25/ZE27，ppb）、`ze14-o3`（只主动）、`ze15-co`、`zc05`（收 0x86 自动转问答、30 s 回主动、故障位）、`zp16`（mg/m³ ×0.01，地址字节 0x00）、`ze03-co/h2s/nh3/o3`（FF 86 … 气体号 小数位 布局，模式命令回 FF 78 01）。`concentration`（型号上报单位）与 `fault` 可 `set`。主动上传按型号间隔；问答由 0x78 切换；主动模式下的 0x86 计 ignored，表外命令计 unmodeled。只建 UART。`state`：model、unit、concentration、code、fault、mode、preheated、frames、reads、ignored、unmodeled、badFrames；发布 status。`mhz19` 另有 `model: 'mhz16'`（0x86/0x87/0x88/0x79，0x99 计 unmodeled）。`pms3003`（24 字节帧，只主动）与 `pms5003st`（40 字节帧：`hcho`、`temperature`、`humidity`）与 `pms5003`/`pms7003` 同一模型。 |
| `ds18b20` | ESP32 族（没有精确边沿）经 OneWire 库接管：固件须用 OneWire 库（DallasTemperature 建在它上面），每个时隙是全部芯片输出线与再与主机位相与，与引脚时序路径逐位等价（ROM 搜索、MATCH/SKIP、转换忙读 0、上电暂存器 0550h = +85 °C、CRC）；时隙的固件耗时按手册典型值补足（复位 960 µs、时隙 70 µs），微秒电气时序不检查。手写位时序到不了传感器，链接审计报 `DEVICE_TAKEOVER_MISSING`。 |
| `buffer` | 四路三态缓冲 / 电平转换（74AHCT125、74HCT125、74HC125；`oe: 'high'` 为 74xx126）。`pins`：`a1`/`y1` 必接，`a2..a4`/`y2..y4` 成对可选，`oe1..oe4` 可选（不接视为有效，接了但悬空不算有效）；`y` 通常接虚拟网。OE 有效时 Y 跟随 A（悬空 A → Y 为 `null`），OE 无效与断电时 Y 高阻。只建逻辑电平，传播延迟与输出摆幅不建模；边沿按上游波形的理想时刻转发，WS2812 接在 Y 后面照样解码。硬件 SPI 字节事务不产生引脚边沿，过不了缓冲器。`state`：`{channels: [{channel, enabled, a, y}], edges}`，`outputs` 事件在使能或输出变化时发布。 |
| `uart-peer` | 通用串口对端（没有专用模型的串口模块；AT 模组、透传、语音/读卡/条码、指纹见下面四行）。`pins: {tx, rx}` 是 **MCU 侧** 的 TX / RX 引脚（与 `vc0706` 相同；硬件串口或同一对引脚上的 SoftwareSerial 都行），`baud`（默认 9600）。动作 `send`，内容四选一：`text`（UTF-8）、`hex`（可夹空白）、`bytes`（0..255 数组）、`data`（base64）。`state`：`{baud, received, sent, hex, text, lines, partial, truncated}`（`lines` 按 LF 切行、去掉行尾 CR，最多保留最近 1000 行与 64 KiB）。断电时不收不发。 |
| `at-modem` | AT 指令蜂窝模组（`model`：sim800 / sim868 / a7670 / sim7600 / air724ug，每个取值的型号见 `chipsBy`；`chips` 列 SIM800、SIM800C、SIM800L、SIM800H、SIM868、A7670C、SIM7600CE、SIM7600CE-T、Air724UG）。`pins: {tx, rx}`（主控视角）。出厂自动波特率的型号（SIM800、SIM868、Air724UG）必须给 `baud`（固件 `begin()` 的值），其余缺省取手册值；`readyMs` 缺省取硬件设计手册的串口可用时间（SIM800 3 s、A7670C 8 s、SIM7600 12 s）。V.250 命令行（回显、V0/V1、拼接、A/）与 27.007/27.005 公共子集：+CPIN、+CSQ、+CREG/+CGREG/+CEREG（按型号）、+COPS?、+CFUN、+CMEE、+CMGF、+CSCS、+CNMI、+CSDH、文本模式 +CMGS（`> ` 提示、Ctrl-Z / ESC）、+CMGR/+CMGL/+CMGD、+CMTI、+CMT、+CLIP、ATD…;、ATA、ATH、RING。来短信按 `+CNMI=<mode>,<mt>,<bm>,<ds>,<bfr>`（27.005 §3.4.1）：<mt> 0 只存储、1 与 3 存储并发 `+CMTI`、2 不存储、文本模式直接发 `+CMT: <oa>,<alpha>,<scts>` + 正文（`+CSDH=1` 时加 `<tooa>,<fo>,<pid>,<dcs>,<sca>,<tosca>,<length>`，`<sca>` 由参数 `smsc` 给出，不给则计 `unmodeled`）；<mode> 0 时这些 URC 留在 TA 缓冲（状态 `buffered`），再设 <mode> 1–3 时按 <bfr> 在 OK 之后送出或清掉；<mode> 取值与 <mt>/<ds> 组合限制按型号手册，手册说出错但没说哪个错误时计 `unmodeled`；PDU 模式的 `+CMT` 计 `unmodeled`。号码与正文按 `+CSCS` 换成 TE 字符集（GSM 7 bit 字母表外的正文按 UCS2 十六进制给出），空 <alpha> 的写法按型号（Air724UG 不带引号）。`set` 改 `sim`（ready/pin/puk/absent）、`registration`（none/home/searching/denied/unknown/roaming）、`rssi`、`operator`；动作 `sms {from, text}`、`call {from}`、`hangup`。手册没写的出厂值（SIM800 的 +CMEE/+CNMI/+CLIP）可用参数 `cmee`、`cnmi`、`clip` 给出，否则依赖它们的行为计 `unmodeled`；数据/HTTP/TCP/GNSS 与其余表外命令不应答、计 `unmodeled`。状态：model、baud、ready、场景、registered、settings（含 cnmi 五项、csdh）、sent、smsSent、lastSms、inbox、buffered、dialed、call、commands、unmodeled。 |
| `esp-at` | ESP8266 Non-OS AT 固件 Wi-Fi 模组（ESP-01 / ESP-01S，`chips` ESP8266EX、ESP-01、ESP-01S）。`pins: {tx, rx}`（主控视角），`baud` 缺省 115200（手册 §2）。模组自己是 Wi-Fi 站点（`provides: ['wifi']`）：没有射频的 MCU（UNO 等）也能接电路里的 `wifi-ap`，模组的协议栈与虚拟局域网说真实的以太网帧，所以连接、`http`、`mqtt`、`udp` 记录与 ESP32 固件的一样，`wifi-ap` 的 `request` 动作能连模组的 TCP 服务器（§16.1）。命令：AT、ATE、AT+RST、AT+GMR（版本三行要电路给 `version`，否则 unmodeled）、AT+UART[_CUR\|_DEF]、AT+CWMODE / CWJAP（含 _CUR/_DEF 与弃用写法，转义 `\"` `\,` `\`）/ CWQAP / CWAUTOCONN / CWDHCP / CIPSTA / CIPSTAMAC、AT+CIPMUX / CIPSTART（TCP、UDP）/ CIPSEND（`OK` 与 `>`，TCP 对方确认后 `SEND OK`）/ CIPCLOSE / CIPSTATUS / CIFSR / CIPSERVER / CIPMODE（透传：20 ms 成包，单独一包 `+++` 退出）/ CIPDINFO / CIPDOMAIN / PING / CIPSTO / CIPSSLSIZE；收到数据 `\r\n+IPD,[<id>,]<len>[,<ip>,<port>]:<data>`；系统消息（`ready`、`WIFI CONNECTED`、`WIFI GOT IP`、`WIFI DISCONNECT`、`[<id>,]CONNECT`、`[<id>,]CLOSED`、`busy p...` / `busy s...`）是文字 + CRLF，前面不加空行。CWJAP 失败：找不到 SSID `+CWJAP:3` + `FAIL`、口令错 `+CWJAP:2` + `FAIL`；`wpa3-sae` 热点（ESP8266 没有 SAE）计 unmodeled。出厂 Wi-Fi 模式手册没写：参数 `mode`（1/2/3），不给且固件没设时依赖它的命令计 unmodeled；Flash（`baud`、`mode`、已存 AP `saved`、`autoconnect` 缺省 true、MAC）跨 AT+RST 与断电保留，上电在 `bootMs`（缺省 0，没有文档给出启动时长）后发 `ready`，存了 AP 且模式含站点时自动连接。`"SSL"` 不伪造握手：不应答、计 unmodeled，目标记进 `state.tls`。模式 2/3 时模组软 AP 占 192.168.4.0/24（ESP-FAQ），经这个网段的站点通信计 unmodeled：把 `wifi-ap` 的 `stationIp` / `gateway` 改到别的网段。手册没有最小时延：命令应答按 §12.1，网络事件在发生时发出，关联与 DHCP 不占仿真时间。状态：baud、ready、mode、connected、ip、wifi、links、connections、server、settings、flash、bytesSent、bytesReceived、sent、tls、commands、unmodeled；发布 `wifi-module`（connected、ip、links、bytesSent、bytesReceived）。 |
| `serial-hmi` | Nextion / 淘晶驰 TJC 串口屏（`model`：nextion / tjc，型号见 `chipsBy`；两家这部分指令与返回码相同）。`pins: {tx, rx}`，`baud` 缺省 9600。屏里跑的是用户的 HMI 工程，电路必须给工程数据 `pages`：`[{name, init?: [指令], components: [{name, id?（缺省按顺序 1、2…）, attrs: {txt?: 文字, val?: 整数, …}, global?, sendPress?, sendRelease?（“发送键值”）, press?: [指令], release?: [指令]}]}]`，第 0 页上电装入；`startup` 是 Program.s 的语句（上电的 `printh 00 00 00 ff ff ff 88 ff ff ff` 这类，Editor v1.65 起由工程决定）。指令以 FF FF FF 结束：赋值 `t0.txt="…"`、`n0.val=…`（从左到右求值，文字只能追加）、`page.comp.attr`（只对 global 控件）、`sys0–2`、`dp`、`bkcmd`、`dim`、`baud`/`bauds`、`sleep`；`page`、`get`（0x70 文字 / 0x71 四字节小端有符号）、`sendme`（0x66）、`click`、`vis`、`tsw`、`ref`、`rest`、`printh`、`prints`。返回码按 `bkcmd`（缺省 2 只回失败）：0x00 无效指令、0x01 成功、0x02 控件、0x03 页面、0x11 波特率、0x1A 变量或属性、0x1B 类型不符等无效运算、0x1E 参数数量、0x20 转义；工程事件代码的错误总是返回。动作 `touch {component, event?: 'press' \| 'release' \| 'tap'（缺省，同一时刻按下再弹起）, value?}`：只有当前页上可见、没被 `tsw` 关掉的控件响应（否则记 `ignored`），勾了发送键值发 `65 页号 控件号 01/00 FF FF FF`，再执行事件代码（EasyNextion 的 `printh 23 02 54 01` 就写在这里）；`value` 先写进 `val`（滑块、双态按钮）。`click` 是否也发 0x65 文档没写，计 unmodeled；绘图、文件、音频指令与睡眠中的指令计 unmodeled。状态：model、baud、bkcmd、sleep、page、pageName、attributes（当前页 `{控件: {属性: 值}}`，`encoding` 参数决定文字怎样解码，缺省 latin1 逐字节）、pages、system、log、touches、commands、unmodeled；发布 `hmi`（page、pageName、attributes）。 |
| `rs485` | 半双工 RS-485 收发器（`chip`：max485 / max3485 / sp3485）。`pins: {tx, rx}` 是 MCU 的 TX（接 DI）与 RX（接 RO），可选 `de`、`re`（常并在一只 MCU 脚上），或 `tied: {de?, re?}`（模块上接死在电源轨）；悬空的 DE/RE 依赖它的判定计 unmodeled。`baud` 缺省 9600。DE 高：MCU 的字节上总线（整个字节期间 DE 都高才算；字节途中 DE 变了计 `truncated`，典型是 `Serial.write` 后没 `flush` 就放开 DE；DE 低计 `dropped`）。RE 低：总线上的字节交给 MCU（场景 `send` 动作与 uart-peer 同一编码，或 `modbus` 从站的应答；RE 高计 `blocked`）；DE 高且 RE 低时 MCU 收到自己的字节（字节发完时交付）。另一方发字节时 DE 高是总线争用：记 `collision`、计 unmodeled、不交付（接收内容不确定）。数据率超过手册（MAX485 2.5 Mbps、MAX3485 / SP3485 10 Mbps）计 unmodeled。`modbus: {address, holding?, input?}` 声明总线上的一台 Modbus RTU 从站（MODBUS over Serial Line V1.02 / Application Protocol V1.1b3）：03、04、06、16，CRC-16，异常 01/02/03，广播写不应答，别的地址与 CRC 错不应答；请求以 t3.5 静默结束（> 19200 波特时 1.75 ms），随即应答。状态：chip、baud、driver、receiver、busBytes、sent、dropped、truncated、blocked、delivered、echoed、collisions、collisionsAt、bus（按来源 mcu / scene / modbus 分段）、modbus（寄存器、requests、writes）、unmodeled；发布 `rs485`（driver、receiver、busBytes、collisions）。 |
| `rs232` | RS-232 电平转换（`chip`：max232 / max3232 / sp3232，SP3232E）：逻辑内容不变，收发、`send` 与状态同 `uart-peer`，另有 chip、unmodeled（`baud` 超过手册保证的 120 kbps 时计 1）。 |
| `uart-bridge` | 串口透传模组（`model`：hc05 / hc06 / hc12 / e32 / e49 / transparent，型号见 `chipsBy`）。`pins: {tx, rx}`，可选引脚按型号（`variants.pins`）：hc05 `key`、`state`，hc12 `set`，e32/e49 `m0`、`m1`、`aux`；型号外的引脚加载时 `SIM_CIRCUIT_INVALID`。数据模式下 MCU 的字节到空中一侧（`state.air` 与 `serial` 事件，与 uart-peer 同形），动作 `send`（与 uart-peer 同一编码）把空中字节交给 MCU，`connect` / `disconnect` 控制连接型链路（`link: connection`；连上前 MCU 的字节丢掉计 `dropped`，HC-06 进 AT 解释器）。`transparent` 必须给 `baud` 与 `link`。配置态：HC-05 KEY 高上电 38400 AT（\r\n 结束），HC-06 未连接时按字节间隔 `atGapMs` 受理 AT，HC-12 SET 低 40 ms 后受理、新波特率退出时生效，E32/E49 配置态 9600 十六进制命令（C1C1C1 读、C0/C2 写）。状态：model、link、baud、mode、connected、dropped、air、airSent、airReceived、settings、commands、unmodeled。 |
| `uart-event` | 串口事件源（`model`：su-03t / vc-02 / hlk-v20 / rdm6300 / gm65 / generic；`chips` US516P6、HLK-V20、RDM6300、GM65，每个取值的型号见 `chipsBy`）。`pins: {rx}`（主控 RX，接模块 TX），可选 `tx`（MCU 发来的字节只记录，每段计一次 `unmodeled`）。动作 `event`：table 格式 `{id}` 发 `frames` 里那一帧（语音模组的帧由项目在厂家平台的配置给出，`frames` 必填；SU-03T 手册没写波特率，`baud` 必填）；em4100-ascii（RDM6300，9600）`{tag}` 发 02 + 10 位 ASCII 卡号 + 2 位 ASCII 异或校验 + 03，`{present: false}` 卡离场，`repeatMs` 为在场重发间隔（0 = 标准版不重发）；line（GM65，9600）`{text}` 发文本 + `suffix`（必填，手册没标出厂尾缀）。状态：model、format、baud、events、sent、received、last、present、unmodeled。 |
| `fingerprint` | EF01 包协议指纹模组（`model`：as608 / zw111，型号见 `chipsBy`；`chips` AS608、ZW111）。`pins: {tx, rx}`，可选 `wak`（有手指时高）。缺省 57600（N × 9600）、地址 FFFFFFFF、口令 0；指纹库由参数 `templates`（"页号=手指名,…"）给出，`set` 改 `finger`（传感器上的手指名，`""` = 没有）与 `image`（good / messy / few-features）。GenImg / GenChar / Match / Search / HighSpeedSearch / RegModel / Store / LoadChar / DeletChar / Empty / WriteReg / ReadSysPara / SetPwd / VfyPwd / SetAdder / TemplateNum / ReadIndexTable；同名手指得分为 `matchScore`。处理 `processMs`（缺省 400）、搜索 `searchMs`（缺省 300）、上电 `bootMs`（缺省 100）取手册上限；地址不符不应答，口令改过后 VfyPwd 前不接收（计 ignored）；数据包传送等计 `unmodeled`。状态：model、finger、image、baud、passwordOk、buffers、templateCount、enrolled、lastSearch、commands、badPackets、ignored、unmodeled。 |
| `ble-central` | `read` / `write` / `subscribe` 的目标是 `uuid`（特征）或 `handle`（二选一）。句柄只认本设备自己发现的属性表：`state.attributes` 与 `discovered` 事件里的 `[{handle, uuid, role: 'service' \| 'characteristic' \| 'value' \| 'descriptor', end?, properties?, characteristic?}]`。`read` / `write` 可对任何表内句柄（特征值、描述符）；`subscribe` 的句柄是特征值句柄或它的 CCCD 句柄。表外句柄发 `error` 事件。<br>**时序**：ATT 回合同步续接——固件的回应在 ACL 到达时，手机在同一仿真时刻发出下一条请求（发现、读、写、订阅都一样），所以订阅完成的时刻与之后收到的通知数只由固件决定，同一固件、电路与种子每次运行逐值相同，与主机负载无关。请求在途时链路断开（固件断开、控制器复位、手机掉电）：这一项记 `failures` 的 `BLE_LINK_LOST`（带 `action` 与目标），之后排队的动作等下一次连接再执行。`state.services[].characteristics[]` 带 `handle`、`declaration`、`descriptors`。<br>**UUID**：按 Bluetooth Core Spec Vol 3 Part B §2.5.1，16/32 位 UUID 与 SIG 基 UUID（`0000xxxx-0000-1000-8000-00805F9B34FB`）展开后的 128 位等价；动作的 `uuid` 接受 4 / 8 位十六进制（可带 `0x`）、带或不带连字符的 128 位，大小写不限，规范化后比较，不是 UUID 的写法以 `SIM_CIRCUIT_INVALID` 失败。固件用 128 位定义 2A37、宿主写 `"2a37"` 是同一个特征。`state`（`services`、`attributes`、`notifications`、`log`、`failures`）与事件里的 UUID 一律是规范形式：小写；SIG 基 UUID 缩成 4 位（如 `2a37`，高 16 位不为 0 时 8 位），其余保留带连字符的 128 位（如 `4fafc201-1fb5-459e-8fcc-c5c9c331914b`）。<br>**动作失败**：目标不在本设备发现的属性表里、不能订阅、没有 CCCD 时，发 `error` 事件，同一条进 `state.log` 与 `state.failures`：`{action: 'read' \| 'write' \| 'subscribe', code, uuid?, handle?, message}`，`code` 为 `BLE_TARGET_NOT_FOUND`（没有这个 uuid / handle；message 列出已发现的特征）、`BLE_TARGET_NOT_SUBSCRIBABLE`（句柄不是特征值或它的 CCCD）、`BLE_NO_CCCD`（特征没有 CCCD，不能通知 / 指示）。服务器拒绝请求是 `att-error`（带 ATT 错误码）。宿主应把 `failures` 回给用户（如“订阅 2a38 失败：固件里没有这个特征”），不要只看通知数为 0。 |
| `ble-peripheral` | 虚拟 BLE 外设 / 信标：固件做中心或扫描者时的对端，参数、广播、连接与 GATT 服务器见 §16.3。 |
| `mcp2515` | Microchip MCP2515 SPI CAN 控制器（DS20001801J），总线一侧是理想总线：场景注入的帧与固件发出的帧共用一条时间线，固件的帧总有场景节点应答。`pins: {mosi, sck, cs}` 必接，`miso`、`int`（低有效）、`rx0bf`、`rx1bf`、`tx0rts`..`tx2rts`、`reset` 可选；`oscillatorHz` 必填（模块晶振，常见 8 MHz / 16 MHz，手册无缺省）。表 12-1 全部指令；模式（配置/正常/睡眠/只听/环回，REQOP 等发送完成才切换，OPMOD 读回）；位时序由 CNF1..3 与 `oscillatorHz` 算出（`state.bitrate`、`samplePointPct`、`bitTiming`，违反 5.5 节约束时不收发、计 `unmodeled`）；帧时长按 CAN 2.0B 位串（CRC-15 与填充位）精确计算，EOF 结束时 TXREQ 清零/TXnIF、或装入接收缓冲/RXnIF，之后 3 位间歇。动作 `frame {id, ext?, rtr?, dlc?, data?, bitrate?}`：`data` 为十六进制串或 0..255 数组（≤ 8 字节，远程帧不带），`id` 按 `ext` 限 11/29 位，`dlc` 缺省为数据长度；`bitrate` 与配置相差超过 1.7%（5.6 节）时收不到、计 `unmodeled`。正常与只听模式接收（只听不管滤波器），配置模式与睡眠不收（睡眠时 WAKIE 置位则唤醒进只听，这一帧丢弃），环回模式的注入计 `unmodeled`；同时就绪的帧按仲裁位决胜，固件输了置 MLOA 重发（单发模式置 ABTF 不重发）。状态：mode、requestedMode、bitTiming、bitrate、samplePointPct、oneShot、abortAll、txBuffers、rxBuffers、filters、masks、sent / sentCount / lastSent、received / receivedCount / lastReceived（最近 `keep` 条，缺省 64）、dropped、overflows、queued、canintf、caninte、intAsserted、eflg、tec、rec、ignored、unmodeled；事件 `can`（§9）。错误帧、错误计数、错误被动与离线、CLKOUT/SOF 不建模。 |
| `tm1637` | 两线 CLK/DIO 的四位七段数码管模块（TM1637，Titan Micro 手册 V2.4）。`pins: {clk, dio}`；参数是模块接线：`digits`（1..6，缺省 4，用到 GRID1..digits，从左到右）、`points`（SEG8 的接法：`colon` 缺省 = 只有第 2 位的 SEG8 接中间冒号，常见四位时钟模块；`decimal` = 每位的小数点；`none`）、`pullups`（缺省 `true`，模块板载的 CLK/DIO 上拉，随模块供电；库靠 `pinMode(INPUT)` 释放 + 上拉出高电平）。`state`：`{on, brightness (0..7，显示控制 B2..B0), pulse ('1/16'..'14/16'), segments (各位显存原值，B0..B6 = a..g，B7 = SEG8), glyphs (各位字形；没有对应字形的段型给 U+E000 + 段型), colon? (points=colon), dots? (points=decimal), text (各位与冒号 / 小数点拼成，如 "12:34"、"1.234"), mode: {write, autoIncrement, test}, address (0xC0..), writes, acks}`。显示关时 `segments` / `text` 照旧是显存内容，以 `on` 为准。上电：显存全 0、显示关、亮度 0（手册只规定地址 C0H，其余为模型取值）。按键扫描不建模：读键字节不驱动 DIO，读出 0xFF（手册的“无键”）。只看边沿次序不量时长，AVR 与 ESP 族（`via: 'hal-shim'`）都是 `level: 'device'`。 |
| `wifi-ap` | 参数、虚拟时间服务器（NTP）、虚拟 MQTT broker、TLS 的处理与 `state` 见 §16.1；固件实际交给驱动的凭据与连接结果在结果的 `radio`（§16.2）；断电的语义与限制见 §5.1。 |

### 人机按键的最短脉冲

运行中注入可发 `{ device: "btn", action: "release", minimumMs: 80 }`。设备从本次 `press` 的固件时刻计算 80 ms，只补足剩余时间。长按超过下限时立即释放。新的 `press` 会取消旧释放；掉电不取消（手照样在那一刻松开，见下一节）。省略 `minimumMs` 时立即释放；精确场景和 `hold` 的时长保持原义。宿主墙钟不参与此设备计时。

### 保持输入与供电（`button`、`keypad`、`rotary-encoder`）

按键、键盘矩阵的键、编码器的 A/B 滑动触点与按压开关都是**机械触点**：按着哪些键、转轴在哪、按下次数，以及 `hold` / `type` / `release.minimumMs` 到点的松开，是手的事实，**与供电无关**：

- 设备没电（自己的开关关着或供电来源没电，§5.1）时：`press` / `release` / `hold` / `rotate` 照样改变 `state`（`pressed`、`presses`、`position`……）并发 `press` / `release` 事件，到点的松开照样在它自己的时刻发生（`rotary-encoder` 断电期间的 `turned` / `release` 事件在下一次读状态、发布或上电补齐时发出）；
  但触点**不作用在引脚上**——引脚只剩板载电阻（`pull`）或浮空，固件读不到按键。掉电不松手：掉电前按着的键掉电后仍是 `pressed: true`。
- 设备**再有电的那一刻**，按此刻的触点状态重新接到引脚上（掉电期间按下、一直按着的键在上电那一刻接通，固件上电读到的就是按着），不用等下一次按、松。
- 所以设备有电时 `pressed`（`keypad` 的 `pressed` 列表、编码器的 `a` / `b` / `pressed`）与引脚电平总是一致；没电时 `pressed` 可以是 `true` 而引脚是释放电平，宿主判断“固件看到了按键”应读引脚或固件行为，不要只看 `pressed`。
- `keypad` 的行列线电平是按下的键与 MCU 扫描驱动的解算结果：上电时按此刻按着的键与 MCU 的驱动重新解算。

### 开关执行器与时长

`switch-actuator` 在供电且 GPIO 处于声明的有效电平时工作，证据等级为 `device`。它模拟开关行为，可用于有源蜂鸣器、继电器、振动马达、MOS 开关负载、风扇、泵、电磁铁、电磁阀和雾化片驱动板。电路写法：

```js
{ id: 'bz', type: 'switch-actuator', pins: { pin: 'GPIO10' }, kind: 'buzzer-active', activeLevel: 'low', minPulseUs: 1000 }
```

- `kind` 必填：`buzzer-active`、`relay`、`vibration`、`mosfet-load`、`fan`、`pump`、`solenoid`、`valve` 或 `atomizer`。它只说明负载是什么：流量、吸合时间、行程与喷雾量都不建模。
- `atomizer` 是带振荡电路的雾化片驱动板的开关脚。雾化片靠超声频率工作（Seeed Grove 雾化模块是 105 ±5 kHz），固件直接用 20 kHz 以上的方波推它时，开关模型说不出有没有起雾：每次上电计一次 `unmodeled` 并发 `unmodeled {reason, frequencyHz}`。
- `activeLevel` 必填：`high` 或 `low`。浮空和掉电都停止工作。
- `minPulseUs` 是微秒数，默认 0。短于阈值的有效电平不计为工作；达到阈值时确认工作，时长从有效电平开始计算。设备掉电中断计量，重新上电的工作段独立计算，保留此前的累计值。

开关执行器、`led` 与 `speaker` 共用以下时长状态（同一个计量器、同一套名字；扬声器的“工作”是一段声音，见 §12 扬声器，它用 `active` 表示正在响、不另给 `on`），可用作断言或探针的 `path`：

| 状态 | 含义 |
| --- | --- |
| `on` | 当前是否工作 |
| `onCount` | 进入工作状态的次数 |
| `onMs` | 当前工作已持续多久；未工作时为 0 |
| `lastOnMs` | 最近一次已结束的工作时长；此前没有完成过则为 `null` |
| `longestOnMs` | 最长一次工作时长（含正在进行的一段） |
| `totalOnMs` | 累计工作时长，包含当前工作段 |
| `lastOnAtMs`、`lastOffAtMs` | 最近一次开始、停止工作的仿真时刻；相应转换未发生时为 `null` |
| `timing` | `controlled`（引擎推进仿真时钟）或 `wall`（QEMU 随宿主墙钟运行） |

数值时长与时刻均为毫秒，由同一引擎时钟的边沿积分，不依赖事件发布或采样间隔。QEMU 的时长会随宿主负载波动；宿主应将 `timing: 'wall'` 的时长和时刻作为诊断数据，禁止据此判断验收是否通过。

### 12.0 UART 只接一个方向

`tx`（MCU 的 TX）与 `rx`（MCU 的 RX）是两根独立的线。设备的 `optionalPins` 允许时可以只接一根：只接 `tx` 的设备照样收到固件发的字节，自己写的字节没有线可走，固件收不到；只接 `rx` 的设备照样发。一根都不接报 `SIM_CIRCUIT_INVALID`。
硬件串口按接了的那根脚归属，软件串口只采样或只驱动接了的那根。ESP32 族按 TX 脚、RX 脚分别归属，同一路串口的两个方向可以接两个设备。AVR、经典 ESP32 与 ESP8266 有真实固件用例；RP2040、STM32 是离线用例。

### 12.1 UART 请求-应答型设备的应答时刻

`at-modem`、`esp-at`、`serial-hmi`、`uart-bridge`（配置态）、`ld2410`、`ld2450`、`mhz19`、`winsen-gas`、`pms5003` / `pms7003` / `pms3003` / `pms5003st`（被动读取与模式、睡眠命令的应答）、`dfplayer-mini` / `yx5300`、`jq-dy-player`、`syn6288`、`vc0706` 的手册都只给最大响应时间或不给时延，模型不取任何“处理时间”常数，按同一条规则（`src/sim/devices/reply.mjs`）决定对命令的应答何时开始：端口安静一个 8N1 字符时间之后——MCU 没有正在发的字节（起始位已上线也算）、最近一个字符时间里没收到字节、设备自己已发出的字节（AT 回显）发完也已过一个字符时间。一个字符时间的空闲是 UART 判定报文结束的判据（空闲帧）；AT 命令行按 ITU-T V.250 §5.6.1，主机会在 S3（CR）之后追加 LF，只能半双工收发的主机（AVR SoftwareSerial 发字节时关中断）收完 CR 的回显才发 LF，所以应答排在 LF 及其回显之后，不会压在主机还在发的字节上。以 9600 波特、回显打开、`println` 发命令的 SoftwareSerial 主机为例，应答在 LF 收完后约两个字符时间开始。设备主动发的内容（URC、上报帧、播完通知）在发生时发出，不受此规则约束。
MCU 发来的字节不论来自硬件 USART 还是同一对引脚上的位翻转串口（SoftwareSerial），都在它的停止位结束时（起始位 + 一帧）交给设备，“最近收到一个字节”从那一刻算；位翻转串口在停止位中点采样后就开始检测下一个起始位（ATmega328P 手册 §20.8.2 的提前起始位检测），停止位略短的发送器背靠背发的字节不会丢。

## 13. 描述文件设备：`i2c-sensor` 与内置描述文件

“简单的 I2C 传感器”可以只写一份描述文件（纯数据，可 JSON 序列化）就能仿真。内置的 `sht3x`、`bh1750`、`tmp102`、`sht4x`、`sht2x`、`htu21d`、`hdc1080`、`ads1115`、`ads1015`、`ina3221`、`adxl345`、`sgp40`、`max31865`、`mcp9808`、`shtc3`、`max17043`、`max17044`、`ms5611`、`ms5803-01ba`、`ms5803-14ba`、`ms5837-30ba`、`ms5837-02ba`、`lsm6ds3`、`lsm6dso`、`l3g4200d`、`mma8451`、`mma8452`、`veml7700`、`opt3001`、`opt3002`、`max31856`、`mcp9600`、`mpl3115a2`、`bmp580`、`lps25h`、`lps35hw`
就是描述文件变成的设备类型，电路写法、参数、`set` 动作与其他设备完全一样。寄存器指针型描述文件声明了 `spi` 段时，另有一个四线 SPI 的同名设备 `<type>-spi`（目前是 `adxl345-spi`）；没有 I2C 的芯片（描述文件不写 `address`）只有 SPI 设备，type 不加后缀（目前是 `max31865`）：
同一份寄存器、物理量、状态与目录描述，`pins: {mosi, sck, cs}`，可选 `miso`（不接时固件读不到芯片），没有 `address`。寄存器指针型 SPI 靠 MOSI 上的头字节寻址，所以 `mosi` 必接；MOSI 上没有确定数据（悬空）的头字节或写字节计 `unmodeled`，不编造。

内置描述文件设备的参数（`address` 之外都是 `set` 可改的物理量，标“常量”的只能在电路里给）：

| type | 芯片 | `address`（缺省 / 可选） | 物理量与常量 |
| --- | --- | --- | --- |
| `sht4x` | Sensirion SHT40/41/43/45 | 0x44 / 0x45、0x46 | `temperature` −40..125 °C、`humidity` 0..100 %RH；常量 `serial`（32 位序列号） |
| `sht2x` | Sensirion SHT20/21/25 | 0x40（固定） | `temperature` −40..125 °C、`humidity` 0..100 %RH |
| `htu21d` | TE HTU21D(F) | 0x40（固定） | 同 `sht2x` |
| `hdc1080` | TI HDC1080 | 0x40（固定） | `temperature` −40..125 °C、`humidity` 0..100 %RH；常量 `serial`（41 位） |
| `ads1115` / `ads1015` | TI ADS1115（16 位）/ ADS1015（12 位） | 0x48 / 0x49、0x4a、0x4b | `ain0`..`ain3` −0.3..5.8 V（对 GND） |
| `ina3221` | TI INA3221 | 0x40 / 0x41、0x42、0x43 | `volts1..3` 0..26 V（总线）、`amps1..3` −1000..1000 A；常量 `ohms1..3`（分流电阻，缺省 0.1 Ω） |
| `adxl345` / `adxl345-spi` | Analog Devices ADXL345（I2C / 四线 SPI 模式 3） | 0x53 / 0x1d（SPI 无地址） | `x`、`y`、`z` −100..100 g（缺省 0, 0, 1） |
| `max31865` | Maxim MAX31865 RTD 数字转换器（只有 SPI，模式 1 与 3）；`pins: {mosi, sck, cs}`，可选 `miso`、`drdy` | 无 | `temperature` −200..850 °C（铂电阻温度，按 Callendar–Van Dusen 换算成电阻）、开关量 `open`（RTD 元件开路：满量程、故障周期 D5）、`shorted`（短路：0）、`overvoltage`（过压/欠压：D2，ADC 停止更新）；常量 `r0`（0 °C 电阻，缺省 100 Ω）、`rRef`（参考电阻，缺省 430 Ω） |
| `mcp9808` | Microchip MCP9808 | 0x18 / 0x19..0x1f | `temperature` −40..125 °C |
| `shtc3` | Sensirion SHTC3 | 0x70（固定） | `temperature` −40..125 °C、`humidity` 0..100 %RH；常量 `idInfo`（ID 里因片而异的位） |
| `max17043` / `max17044` | Maxim MAX17043（1 节）/ MAX17044（2 节）电量计；可选 `alrt` 脚（开漏，报警时拉低） | 0x36（固定） | `cell` 0..5 V / 0..10 V（CELL 脚电压）、`soc` 0..100 %（ModelGauge 输出，直接注入） |
| `ms5611` | TE MS5611-01BA03 | 0x77 / 0x76 | `temperature` −40..85 °C、`pressure` 10..1200 mbar |
| `ms5803-01ba` | TE MS5803-01BA | 0x77 / 0x76 | `temperature` −40..85 °C、`pressure` 10..1300 mbar |
| `ms5803-14ba` | TE MS5803-14BA | 0x76 / 0x77 | `temperature` −40..85 °C、`pressure` 0..14000 mbar |
| `ms5837-30ba` | TE MS5837-30BA | 0x76（固定） | `temperature` −20..85 °C、`pressure` 0..30000 mbar |
| `ms5837-02ba` | TE MS5837-02BA01 | 0x76（固定） | `temperature` −40..85 °C、`pressure` 10..2000 mbar |
| `lsm6ds3` / `lsm6dso` | ST LSM6DS3 / LSM6DSO | 0x6a / 0x6b | `accelX`..`accelZ` −50..50 g（缺省 0, 0, 1）、`gyroX`..`gyroZ` −5000..5000 dps、`temperature` −40..85 °C |
| `l3g4200d` | ST L3G4200D | 0x69 / 0x68 | `x`、`y`、`z` −5000..5000 dps |
| `mma8451` | NXP MMA8451Q（14 位） | 0x1d / 0x1c | `x`、`y`、`z` −16..16 g（缺省 0, 0, 1；按 FS 钳位）；可选脚 `int1`、`int2`（DRDY） |
| `mma8452` | NXP MMA8452Q（12 位） | 0x1d / 0x1c | 同 `mma8451` |
| `veml7700` | Vishay VEML7700 | 0x10（固定） | `lux` 0..140000 lx（传感器线性响应；超过 1000 lx 计 unmodeled） |
| `opt3001` | TI OPT3001 / OPT3004 | 0x44 / 0x45、0x46、0x47 | `lux` 0..200000 lx（超过 83865.6 lx 饱和并置 OVF） |
| `opt3002` | TI OPT3002 | 0x44 / 0x45、0x46、0x47 | `irradiance` 0..20000000 nW/cm²（505 nm 等效） |
| `max31856` | Maxim MAX31856 热电偶转换器（只有 SPI，模式 1 与 3）；`pins: {mosi, sck, cs}`，可选 `miso`、`drdy` | 无 | `temperature` −270..1820 °C（热端，按 CR1 型号钳位）、`coldJunction` −70..150 °C、开关量 `open`（断线）、`ovuv`（输入过压/欠压） |
| `mcp9600` | Microchip MCP9600 | 0x67 / 0x60..0x66 | `hot` −200..1800 °C、`coldJunction` −40..125 °C；常量 `revision`（缺省 0x10） |
| `mpl3115a2` | NXP MPL3115A2 | 0x60（固定） | `pressure` 20000..110000 Pa、`temperature` −40..85 °C |
| `bmp580` | Bosch BMP580 | 0x46 / 0x47 | `pressure` 30000..125000 Pa、`temperature` −40..85 °C；可选引脚 `int` |
| `lps25h` | ST LPS25H | 0x5d / 0x5c | `pressure` 260..1260 hPa、`temperature` −30..105 °C |
| `lps35hw` | ST LPS35HW | 0x5d / 0x5c | `pressure` 260..1260 hPa、`temperature` −40..85 °C |
| `sgp40` | Sensirion SGP40 | 0x59（固定） | `sraw` 0..65535 ticks（芯片报告的原始信号，缺省 30000 只是起点）；常量 `serial`（48 位） |

各型号依据的手册版本、建模与不建模的行为写在 `src/sim/devices/described/<文件>.mjs` 文件头，`simDescriptors()` 返回同样的数据。
宿主要接一个 iterb 没有内置的同类元件时，直接把描述文件内联进电路：

```json
{ "id": "rh", "type": "i2c-sensor", "pins": { "sda": "GPIO8", "scl": "GPIO9" },
  "descriptor": { "type": "my-sensor", "datasheet": [{ "name": "…", "version": "…", "sections": ["…"] }], "protocol": "command", "…": "…" },
  "address": "0x40", "values": { "temperature": 21.5 } }
```

| 字段 | 含义 |
| --- | --- |
| `descriptor` | 必填。形状见 `src/sim/devices/described/AGENTS.md`；`simDescriptors()` 返回内置描述文件的副本（type → 描述文件，纯数据），是完整范例，改过后即可内联。 |
| `address` | 可选，缺省取 `descriptor.address.default`，必须在 `descriptor.address.allowed` 里。 |
| `values` | 可选，物理量与常量参数的初值（按名字），取值在描述文件给的 `min..max` 内。 |
| `pins.rst` | 可选，描述文件声明了 `resetPin`（名字必须是 `rst`）时可接。 |

- 动作只有 `set`：`{device, action: 'set', <物理量名>: 值, …}`，取值与类型按目录 §19 在调度前校验。内联模型可用 `simDevices({descriptor})` 查看其参数。
- 描述文件的任何问题（缺数据手册出处、未知引用或算子、地址不合法、帧/程序/运行器名字对不上……）在固件启动前以 `SIM_CIRCUIT_INVALID` 失败，`message` 逐条列出问题。
- `state` 是描述文件 `state` 投影出的对象（投影里没写 `unmodeled` 时自动补上，§9.1）；没写 `state` 时为 `{<物理量>…, <寄存器>…, <标签>…, measurements, reads, ignored, writes, unmodeled, measuring, raw}`。
  命令表里没有的命令码（描述文件没声明 `command.unknown` 反应时）与寄存器表里没有的地址，读写都计 `unmodeled` 并发事件 `unmodeled {reason, command | register}`；手册明写了表外地址读出什么的芯片（`max31865`：无效地址读 FFh）在描述文件里声明 `pointer.unmappedRead: 'fill'`，这样的读按手册给出 `fill`、不计 `unmodeled`，表外地址的写照旧计。
- 开关量物理量（`open` 这类故障注入）在目录里是 `type: 'boolean'` 的 `setParams`。
- SPI（`<type>-spi` 与只走 SPI 的描述文件设备）：片选有效期间第一个字节是头字节，读写位、突发位与寄存器地址的位置由描述文件的 `spi.header` 声明；头字节与写数据期间不驱动 MISO，读数据在接了 `miso` 且描述文件的 `miso` 条件为真时驱动
  （`adxl345-spi`：DATA_FORMAT 的 SPI 位置 1 即 3 线模式时不驱动）。MCU 的 SPI 模式与手册不符的事务（手册允许几个模式时不在其中）、没有突发位却继续时钟的字节不编造结果：不写、不驱动，计 `unmodeled` 并发事件 `unmodeled {reason}`。
  位翻转 SPI 下按手册模式的时钟相位逐位驱动读数据（`max31865` 模式 1/3 按片选时 SCK 的电平自动适应 CPOL）。
  描述文件的帧可以声明事件（如 `read`），事件 `data` 也由描述文件给出。
- `level` 是 `device`：固件自己的驱动代码真实运行，设备模型从总线得到事务（ESP 族 `via: 'hal-shim'`）。
- 能表达的：写命令（可带参数字节）或指针 → 测量时间 → 读字节；物理量经线性换算、补码、量化、饱和与 CRC-8 编码；单次 / 连续 / 周期测量、时钟延展、忙窗口（手册只给上限的写 `{busy, bound: 'max'}`：上限之内来的命令照常执行并计 `unmodeled {reason, command, atUs, maxUs}`，§9.1）、复位脚、按字节或整字写入的寄存器、
  按字节或按寄存器递增的指针、写指针触发测量、读寄存器清标志、按条件让地址头 NACK（测量进行中），以及寄存器指针型器件的四线 SPI（头字节位声明、突发、MISO 驱动条件）。
  表达不了、仍是手写模型的：单总线位时序（DHT、DS18B20）、按引脚边沿工作的器件（HX711、TCS3200）、UART 帧协议、显示控制器、需要迭代反解的补偿公式（BMP280、BME680）、FIFO 与中断引擎较多的器件、
  SPI 上的命令/应答帧、头字节期间就回状态、读时 MOSI 是下一个地址、成对写入或两字节头的 SPI 约定。内联描述文件（`i2c-sensor`）只走 I2C。

### 13.1 寄存器驱动电路引脚

内置描述文件的 `pins` 声明数字强驱动/弱拉电平、PWM 或模拟电压，自动成为设备的可选接线；`pin.<name>` 读取数字/PWM 脚实际网络电平。数字/PWM 可接 MCU GPIO 或 `net:<name>` 器件网络，DAC 当前只能接 MCU ADC。未接线的端口仍保留自己的输出状态；模拟输出未驱动的模型基线为 0 V，不模拟浮空电容和输出阻抗。

`pcf8574`（0x20–0x27）有 p0–p7/int；`mcp23017`（0x20–0x27）有 gpa0–gpa7/gpb0–gpb7/rst；`pca9685`（默认 0x40）有 out0–out15/oe；`mcp4725`（默认 0x62，0x60–0x67）有 out 和电源参数 vdd（2.7–5.5 V，默认 3.3 V）。输出事实通过各设备 `observations[].published` 公布，不需宿主手写词表。

模型边界：MCP23017 仅 BANK=0 顺序 GPIO，不支持中断引擎；PCA9685 标称内部 25 MHz，外部时钟与地址别名不建模；MCP4725 EEPROM 编程不建模。尝试已识别的不支持模式增加 `unmodeled` 并发原因事件；外部时钟模式不伪造内部 PWM。固定接线的内联 `i2c-sensor` 拒绝声明输出脚，需注册内置描述文件。描述格式见 `src/sim/devices/described/AGENTS.md`。

同网的外设驱动分别按设备归属记录，释放一个设备不会清掉另一个设备的输出；相反的外设驱动电平报 `SIM_PIN_CONTENTION`。

## 14. 屏上文字（ESP32 族与 RP2040，`level: 'library'`）

屏幕设备只给整帧像素；要断言“屏上显示了 GAME OVER”，用文字事实。ESP32 族与 RP2040（arduino-pico，rp2040js）接电路时，固件替身在图形库的文字入口**执行之后**上报“文字 + 坐标 + 字号”，绘制本身不变。
两边接管同一组 Adafruit GFX / SSD1306 / U8g2 入口（同一份替身代码）；ESP32 族的帧走 UART0 行协议，RP2040 的帧走 `BKPT 0x5A`（模拟器当场读走，固件时间不变）。TFT_eSPI 只在 ESP32 族上接管：

| 库 | 接管的入口 |
| --- | --- |
| Adafruit GFX（Adafruit_SSD1306、Adafruit ST77xx/ILI9341 等子类的 `print`/`write`） | `Adafruit_GFX::write(uint8_t)`、`fillScreen`；SSD1306 另有 `begin`、`display`、`clearDisplay` |
| U8g2 | `u8g2_DrawStr`、`u8g2_DrawUTF8`、`u8g2_DrawGlyph`（`print` 走它）及 `X2` 版本；`ClearBuffer`、`FirstPage`、`NextPage`、`SendBuffer`、`UpdateDisplay(Area)` |
| TFT_eSPI（`print`/`println`/`printf`、`drawString`、`drawCentreString`/`drawRightString`、`drawNumber`、`drawFloat`；内置字库 1/2/4/6/7/8、自由字体、平滑字体） | sketch 构造对象用的构造函数 `TFT_eSPI(int16_t, int16_t)`：替身原位构造同布局子类，库内部画字的三个虚函数 `drawChar(uniCode, x, y, font)`、`drawChar(x, y, c, color, bg, size)`、`drawGlyph(code)` 先照常执行再上报（嵌套只报最外层）；`fillScreen` 清屏 |

**绘图面与归属。** 绘图面是固件里的一个图形库对象（`surface`：`adafruit-gfx#1`、`u8g2#1`……按出现顺序编号）。它画在哪块屏上，由替身在库调用前后打的括号决定：括号期间收到总线事务（I2C 地址头被应答、SPI 片选中的字节）的设备就是这块面的屏（`devices`）。
直接绘制的驱动（ST77xx 等）写字时就有流量；带缓冲的驱动（SSD1306、U8g2）在 `begin`、刷新时才有。归属一旦确定，之后没有流量的括号不会清掉它。多任务同时往别的设备发数据时归属可能多出设备，`devices` 是数组。
TFT_eSPI 直接写 SPI 外设寄存器，括号里看不到总线流量：它的文字照常给出，但 `devices` 为空，只能用 `"*"` 断言（屏本身收不到数据，链接审计另报 `tft-espi`，§7）。

**已画与已显示。** 带缓冲的面（SSD1306、U8g2）：清屏（`clearDisplay`/`ClearBuffer`/`FirstPage`/`fillScreen`）只清“已画”，刷新（`display`/`SendBuffer`/`NextPage`/`UpdateDisplay`）时“已画”整体成为“已显示”；直接绘制的面两者相同。
新文字段的框压到旧文字段上时旧的被覆盖（重画分数）；用 `fillRect`/像素盖掉文字不在文字层里，看不见。U8g2 页模式每页重画同样的字，按位置去重。

**文字段（run）：**

```
{ text, x, y, width, height, scale: [sx, sy], anchor, ascent?, dir?, color, surface, library: 'adafruit-gfx' | 'u8g2' | 'tft-espi', devices: [id…], us }
```

- `x`、`y` 是库自己的参考点：`anchor` 为 `top-left`（GFX 经典字体，左上角）、`baseline`（GFX 自定义字体、U8g2 默认）、`top` / `bottom` / `center`（U8g2 `SetFontPos*`）。
- `height`：GFX 经典字体 8 × 纵向倍数，自定义字体 `yAdvance` × 倍数；U8g2 当前字体最大字高 × 倍数（`X2` 版本为 2），`ascent` 是基线以上的高度。`width` 是各字的步进之和。
- TFT_eSPI：坐标是屏幕坐标（已加视口原点），`anchor` 为 `top-left`（内置字库、平滑字体，`drawString` 的基准 `setTextDatum` 已由库换算成左上角）或 `baseline`（自由字体）；`height` 是字库高度 × 倍数（自由字体 `yAdvance` × 倍数，平滑字体 `yAdvance`）。
- `color`：文字颜色。GFX、TFT_eSPI 是 RGB565 数值（如 `0xffe0` 黄）；U8g2 是绘制颜色（`1` 点亮、`0` 擦除、`2` 异或）。颜色不同的相邻字不拼成一段。
- GFX、TFT_eSPI 逐字到达：同一行、同字号、同颜色、紧接上一字的末尾就拼进同一段，换行符与自动换行另起一段；`us` 是这段开始画的时刻。

**断言与探针的 `text` 目标**（与 `device`/`pin` 三选一）：`"*"` = MCU 画的全部文字，设备 id = 归属到这块屏的文字。`state` 是

```
{ surfaces: [{ surface, library, devices, buffered, drawn: [run…], shown: [run…], text }], shown: [run…], text, recent: [run…（最近 64 段）], draws }
```

`text` 是已显示文字按阅读顺序拼成的字符串（同一行的段之间一个空格，行之间与不同绘图面之间是换行符），例如 `{ "text": "oled", "path": "text", "matches": "GAME OVER" }`。

**事件**（`device: null`）：`text`（一段画完：上面的 run）、`text-clear`（`{surface, library, devices}`）、`text-shown`（带缓冲的面刷新：`{surface, library, devices, runs, text}`）。

**结果 `text`**（给了电路就有）：

| 情况 | 内容 |
| --- | --- |
| 固件调用了被接管的入口（链接审计在 ELF 里看到替身的入口） | `{ level: 'library', via: 'text-takeover', libraries: ['adafruit-gfx', 'u8g2', 'tft-espi'…], surfaces, blind? }` |
| ESP32 族固件没有调用这些入口（U8x8 字符接口、只经派生类构造的 TFT_eSPI、手写字模直接写屏……） | `{ level: 'unverifiable', code: 'TEXT_UNOBSERVABLE', reason, blind? }`，`text` 目标的断言 `ok: null` |
| RP2040 固件没有调用 GFX / U8g2 入口（TFT_eSPI、U8x8、GFXcanvas……） | `{ level: 'unverifiable', code: 'TEXT_UNOBSERVABLE', reason, blind? }` |
| 其他引擎（AVR、STM32） | `{ level: 'unverifiable', code: 'TEXT_UNOBSERVABLE', reason }` |
| 整块电路接不上（§7） | `{ level: 'unverifiable', code: <同 unsupported> }` |

`blind` 列出固件里画字却看不见的库，每项 `{library, symbols, reason}`，同时写进 `warnings`（`driver: 'text-unobservable'`）：
`u8x8`（字符接口直接写图块）、`gfx-canvas`（画进 `GFXcanvas` 的字）、`tft-espi-sprite`（画进 `TFT_eSprite` 的字：sprite 在库内部构造，推到屏上的只是像素）、
`tft-espi`（TFT_eSPI 只经用户派生类构造，走基类构造函数，替身接不到）。
可观测与看不见可以同时出现（如屏上直接画字、另有 sprite 画动画）：前者的文字照常给出，后者只在 `blind` 里说明。

TFT_eSPI 的屏配置（驱动、引脚）照库的 `USER_SETUP_LOADED` 机制经构建属性给出，例如 `properties: ['compiler.cpp.extra_flags=-DUSER_SETUP_LOADED -DILI9341_DRIVER -DTFT_MOSI=11 … -DUSE_FSPI_PORT']`。
TFT_eSPI 2.5.43 在 arduino-esp32 3.x 的 S3/C3 上默认 SPI 端口号算错（`FSPI` 为 0），`init()` 写错地址崩溃，真机同样如此；这些芯片要加 `-DUSE_FSPI_PORT`。

## 15. 总线监视器：没有模型的 SPI 元件用 `spi-monitor` 兜底（`level: 'interface'`）

与 `i2c-monitor` 对等：电路里有 iterb 没有协议模型的 SPI 元件时，在它的 CS 上接一个 `spi-monitor`，仿真照常运行，固件对这颗元件的收发变成可断言的数据。

STM32（Renode）的硬件 I2C 总线在每次地址头到达时查询当前应答设备。器件改址后，新地址立即生效。读传输按照 SR1 后接 SR2 释放 ADDR，末字节收到即清除 CR1.STOP，固件可以在读完 DR 后立即发起下一次探测。`i2c-monitor` 也会记录没有器件应答的地址探测，即使这条总线上只有监视器。

动态数字总线隔离由 `bus-gate` 与目标设备的 `gatedBy: ["门控设备 ID"]` 声明。`bus-gate` 可接 `pins.enable`（`enableLevel` 缺省 `high`，可选 `low`）、`pins.supplyA` 与 `pins.supplyB`（高表示该侧已上电），也接受标准设备断电刺激。没接的供电控制默认为有效。I2C 断开后不应答，已经寻址的器件从当次事务移除，已收到的字节照常保留，并且不伪造下游 STOP。SPI 断开时未送出的字节不再到达器件，MISO 不再驱动。公开状态 `connected` 与对应事件反映逻辑连通。供电控制针表示数字电源有效状态，证据粒度随实际引擎的总线事件粒度。宿主通过 `simulation.bus-gates` 或板型支持的 `bus-gate` 设备类型发现能力。

```json
{ "id": "flash", "type": "spi-monitor", "pins": { "mosi": "D11", "sck": "D13", "cs": "D10", "miso": "D12" }, "mode": 0 }
```

| 字段 | 含义 |
| --- | --- |
| `pins.sck` / `pins.cs` | 必接。SPI 总线按时钟线 SCK 归属，`cs` 低电平有效，事务按它归属：同一根 SCK 上的多只从机各接一个监视器，互不串账。没有 CS 的模块无法切分事务，不适用。 |
| `pins.mosi` | 可选。只读器件（MAX6675、MAX31855 这类没有 MOSI 脚的）不接；不接时事务的 `mosi` 记 `null`，也不计 `commands`。 |
| `pins.miso` | 可选。接了才能用 `reply`。 |

所有 SPI 设备（有模型的 `bmp280-spi`、`bme280-spi`、`bme680-spi`、`bme688-spi`、`mfrc522`、`max6675`、`max31855`、`max31865`、`<type>-spi` 与 `spi-monitor`）同一组接线规则：
- 总线 = 一根时钟线：设备的 `sck` 是引擎的硬件 SPI 时钟脚就挂在那个硬件外设上（给了 `mosi` 时它还必须是同一外设的 MOSI 脚，否则只走位翻转解码），否则只走位翻转解码；片选决定事务。
- MOSI 可选（设备自己声明是否必需）：没接 MOSI 的设备照样挂在总线上，收到的 MOSI 字节是 `null`（它的脚上没有数据，规格书定义的只读器件不关心 MOSI）；ESP32 族固件把 MOSI 配到别的脚时，设备听到的是自己那条线的静态电平（高 0xFF、低 0x00、悬空 `null`）。
- 只有接了 `pins.miso` 的设备能把字节交回固件；没接时设备照样收到 MOSI，固件读到总线空闲电平 0xFF。
- 位翻转 SPI（固件自己翻 SCK、读 MISO 脚）：按数据手册声明了时钟相位的器件（`max6675`、`max31855` 与 SPI 描述文件设备 `adxl345-spi`、`max31865`）在自己的 `miso` 脚上逐位驱动，片选释放即高阻；一个时钟周期是前沿加随后的后沿，片选时 SCK 停在非空闲电平留下的那个边沿不算。其余器件位翻转时只收 MOSI，不驱动 MISO。
| `mode` | 可选，0..3：数据手册要求的 SPI 模式。给了就逐事务与 MCU 外设实际的模式比对（`modeOk`、`mode.mismatches`）。 |
| `reply` | 可选，0..255（或 `"0x5a"`）：MISO 上回的固定字节。缺省不驱动 MISO，固件读到总线空闲电平 0xFF——与这颗元件根本没接时一样，监视不改变固件行为；没有模型就说不出它该回什么，所以不编造。要通过“读 ID 不是 0x00/0xFF”这类在线检查时再给一个固定值。没接 `miso` 却给 `reply` 在启动前以 `SIM_CIRCUIT_INVALID` 失败。 |
| `keep` / `maxBytes` | 可选，默认 64：保留最近多少笔事务、每笔保留前多少字节（`length` 总是真实长度，超出时 `truncated: true`）。 |

`state`：

```
{ transactions, bytes, emptySelects, selected,
  mode: { expected, observed, mismatches },
  commands: { "0x9f": 次数, … },            // 每笔事务的第一个 MOSI 字节
  last, open, recent: [事务…] }
事务 = { at, us, mosi: [字节…], miso: [字节|null…] | null, length, truncated, mode, modeOk? }
```

- 事务 = 自己的 CS 有效期间的全部字节；CS 拉低又拉高、中间没有字节的只记 `emptySelects`（上电时 GPIO 初值抖动也落在这里）。`at` / `us` 是 CS 拉低 / 释放的仿真时刻（微秒）；`open` 是 CS 仍有效、尚未结束的那笔。
- 字节是**线上顺序**（先出线的位在最高位）：固件用 LSBFIRST 发 0x01，`mosi` 里是 0x80。所有引擎一致。
- `miso` 是**交回固件的**字节；交不回固件的记 `null`（整笔都没有时 `miso: null`）：ESP32 族未接 MISO 的只写流、STM32（Renode 桥的 MISO 固定回 0xFF，结果不回传，所以这里一律 `null`）。位翻转 SPI（固件自己翻 SCK、读 MISO 脚）记监视器 `miso` 脚在每个采样边沿（上升沿）的电平，即固件读脚会读到的值；没接或悬空的位使整字节记 `null`。
- `mode` 是 MCU 外设在这笔事务第一个字节时的 SPI 模式；来源：AVR 读 SPCR 的 CPOL/CPHA，RP2040 读 SSPCR0 的 SPO/SPH，ESP32 族由替身在 `SPI.begin`/`setDataMode`/`beginTransaction` 时上报；STM32 与位翻转 SPI 不知道，记 `null`（不参与比对）。
- 断言写法：`{ "device": "flash", "path": "transactions", "min": 1 }`、`{ "device": "flash", "path": "last.mosi", "equals": [159, 0] }`、`{ "device": "flash", "path": "commands.0x9f", "min": 1 }`、`{ "device": "flash", "path": "mode.mismatches", "equals": 0 }`；结果与断言的 `level` 都是 `interface`。
- 引擎：凡是 `capabilities` 含 `spi` 的都能接（AVR、RP2040、ESP32 族经替身、STM32 经 Renode）；`simCapabilities().deviceTypes` 据此列出 `spi-monitor`。

## 16. 虚拟局域网与射频事实（ESP32 族）

### 16.1 `wifi-ap`：AP 后面的虚拟局域网

站点有两种：ESP32 族固件自己（关联与 DHCP 由 esp-emu 内建的软 AP 完成，SSID、口令、认证方式不对就真连不上），或电路里的 Wi-Fi 模组 `esp-at`（关联与 DHCP 由仿真的空口按同一判据完成：SSID 相同、加密热点口令相同、`open` 不看口令；地址按 esp-emu 的软 AP，站点 192.168.4.2、网关 192.168.4.1、/24，可用 `stationIp` / `gateway` 改，只作用于模组）。`wifi-ap` 是 AP 后面的网络。参数：

| 参数 | 缺省 | 含义 |
| --- | --- | --- |
| `ssid` / `password` / `auth` | `"iterb"` / `"iterb-password"` / `"wpa2-psk"` | 软 AP 的凭据；`auth` 取 `wpa2-psk` \| `wpa2-wpa3` \| `wpa3-sae` \| `open`。上电前生效（软 AP 在固件启动时按它配置） |
| `dns` | `{}` | `{名字: IPv4}`；`"*.lan"` 匹配任意一级或多级子域，精确名字优先。没声明的名字 NXDOMAIN |
| `http` | `{}` | `{路径或“方法 路径”: 正文或响应对象}`。声明 HTTP 路由后，虚拟主机在 broker 专属端口之外接收 HTTP；未匹配的请求返回 404。 |
| `udpEcho` | `[]` | 原样回显的 UDP 端口 |
| `clientAddress` | `"198.51.100.20"` | 主动 HTTP 客户端的 IPv4 源地址（虚拟局域网内；不连接真实网络） |
| `mqtt` | `false` | 虚拟 MQTT broker（见下）：`false` = 没有 broker；`true` 或对象 = 声明一台 |
| `ntp` | 开启（见下） | 虚拟时间服务器；`false` 关掉 |
| `stationIp` / `gateway` | `"192.168.4.2"` / `"192.168.4.1"` | 只作用于 `esp-at` 这类模组站点：DHCP 给的地址与网关（DNS 服务器同网关），必须同一 /24；ESP32 固件的地址由 esp-emu 定 |
| `provisioned` | `true` | 已配网设备：固件启动前把这台热点的 `ssid` / `password` / `auth` 写进 Wi-Fi 驱动持久化凭据的地方（见下）；`false` = 出厂状态，存储里没有凭据 |

**HTTP 主机。** 原有的 `{"/health":"ok"}` 仍返回 200 与 UTF-8 正文。`{"POST /report":{"status":201,"headers":{"Content-Type":"application/json"},"body":"{}","captureBody":true}}` 为指定方法配置应答。匹配顺序为 `方法 路径`、HEAD 对应的 GET、单独路径。路径逐字匹配请求目标，含查询串；HEAD 返回响应头。`Content-Length`、`Transfer-Encoding`、`Connection`、`Upgrade` 由主机管理，连接在应答后关闭。

- 请求正文完整后才应答。支持跨 TCP 分段的定长正文、`chunked` 与 `Expect: 100-continue`。请求头超过 64 KiB 返回 431，定长正文或分块编码超过 1 MiB 返回 413，正文定界有歧义返回 400。
- 请求默认只记录 `{host, method, path, status}`。路由显式设置 `captureBody: true` 时，再记录 `body`（前 4096 字节，按 UTF-8 解码）、`bodyBytes`（完整正文的字节数）和 `truncated`。请求头不会写入 HTTP 记录。

**时间服务器（NTP，RFC 5905）。** 时间是网络的公共事实，真实网络里任何 NTP 服务器都报同一个 UTC，所以虚拟局域网缺省提供一台：

- `ntp: {time?, address?, hosts?}`，缺省 `time: "2026-01-01T00:00:00.000Z"`、`address: "203.0.113.123"`（RFC 5737 文档网段，不会与局域网或电路里的主机撞上）、`hosts`：`pool.ntp.org`、`*.pool.ntp.org`、`time.nist.gov`、`time.google.com`、`time1..4.google.com`、`time.cloudflare.com`、`time.windows.com`、`time.apple.com`、`time.aws.com`、`ntp.aliyun.com`、`ntp1..7.aliyun.com`、`ntp.tencent.com`、`ntp1..5.tencent.com`、`cn.ntp.org.cn`、`ntp.ntsc.ac.cn` 等（完整表见 `NTP_DEFAULTS`）。给了 `hosts` 就整体替换缺省表。
- 应答时刻 = `time`（仿真时刻 0 对应的 UTC，ISO-8601 或 Unix 毫秒）+ 仿真时钟。esp-emu 时钟受控，同一固件同一电路每次得到同样的字节，断言可以写死日期。
- `hosts` 里的名字解析到 `address`；电路 `dns` 里同名的声明优先。任何地址上 UDP 123 的**客户端模式**（mode 3）请求都应答（与 HTTP 一样，AP 后面只有一台虚拟主机；固件写死公共 NTP 的 IP 也能校时）；其他模式不答但记录。
- 应答：服务器模式（mode 4）、版本照抄请求、层级 1、refid `"SIM"`、origin = 请求的 transmit、reference = receive = transmit = 应答时刻。

**已配网设备（`provisioned`）。** 仿真网络是测试网络，固件不为仿真改：读存储凭据的固件（`WiFi.begin()` 不带参数、WiFiManager `autoConnect()`、IDF 的 `esp_wifi_init` + `esp_wifi_connect`）
要像真机配过网一样连上虚拟热点。iterb 在合并镜像上把本次构建分区表里的 `nvs` 分区（type data / subtype nvs / 标签 `nvs`）换成一页预置内容，写的是 Wi-Fi 驱动自己存下的形状
（arduino-esp32 3.3.12 / ESP-IDF 5.5 实测）：命名空间 `nvs.net80211`，`sta.ssid` = blob 36 字节（u32 小端长度 + 32 字节 SSID），`sta.pswd` = blob 65 字节（64 字节口令 + NUL），`sta.minauth` = u8（`open` 为 0，其余 3 = WPA2_PSK 门槛）。
NVS 其余页保持擦除态留给固件；分区页格式按 ESP-IDF NVS 文档（version 2）。镜像写在 `<buildDir>/nvs/flash.bin`（同时有 `data` 时与文件系统叠在同一个 `data/flash.bin`），`firmware.image` 指向它。

- 固件自己传字面量凭据（`WiFi.begin("ssid", "pass")`）照常以固件为准：存储被覆盖，连不上就如实连不上（§16.2 的 `source: 'firmware'`）。
- 一个电路最多一台 `provisioned` 的 `wifi-ap`（驱动只存一套 STA 凭据），多于一台 `SIM_CIRCUIT_INVALID`；SSID 超过 32 字节、口令超过 64 字节同样。
- 分区表没有 `nvs` 分区时 `SIM_WIFI_PROVISION_UNSUPPORTED`（`fix`：换带 nvs 的分区方案或 `provisioned: false`）。只在装整片 Flash 的引擎（esp-emu、QEMU）上预置。

**TLS 不应答。** iterb 没有证书体系，不伪造握手：接受了的 TCP 连接上收到完整的 TLS ClientHello，就记下目标与 SNI，然后 RST。固件看到的是连接失败，结果里如实有 `tls` 记录。

**虚拟 MQTT broker（`mqtt`）。** 声明了 `mqtt`，虚拟主机就在 broker 端口上说 MQTT（OASIS MQTT 3.1.1，兼容 3.1 的 `"MQIsdp"`）：固件的 MQTT 客户端（真实固件回归用的是 PubSubClient 2.8.0）照常连接、订阅、发布、接收，往返是真实的报文与 TCP。

- `mqtt: true | {port?, address?, hosts?, users?, retained?, history?, payloadLimit?}`，缺省 `port: 1883`、`address: "203.0.113.83"`（RFC 5737 文档网段）、
  `hosts`：`broker.emqx.io`、`broker-cn.emqx.io`、`test.mosquitto.org`、`broker.hivemq.com`、`mqtt.eclipseprojects.io`、`broker.mqttdashboard.com`、`public.mqtthq.com`、`mqtt.flespi.io`（完整表见 `MQTT_DEFAULTS`；给了 `hosts` 就整体替换，`"*.后缀"` 匹配子域）、
  `users: null`（允许匿名与任意凭据）、`retained: {}`、`history: 500`、`payloadLimit: 4096`。不合法（端口越界、未知键、过滤器当主题、空的保留初值……）在固件启动前 `SIM_CIRCUIT_INVALID`，消息里带具体字段。
- 端口：**任何地址**上的 `port` 都归 broker（与 HTTP 一样，AP 后面只有一台虚拟主机；固件写死 IP 也能连）。`hosts` 里的名字解析到 `address`，电路 `dns` 里同名的声明优先。
- 认证：`users: {用户名: 口令}` 声明了就必须带对得上的用户名与口令；没带用户名 CONNACK `0x05`（未授权），用户名未知或口令不对 `0x04`。口令不进结果。
- 协议级别：3.1.1（`"MQTT"` 级别 4）与 3.1（`"MQIsdp"` 级别 3）。**MQTT 5.0 不实现**：按 3.1.1 §3.1.2.2 回 CONNACK `0x01`（不接受的协议级别）后断开，`connects[]` 里如实记 `protocol: 'mqtt-5.0'`、`reason`；5.0 客户端照样能读懂这个回复，固件看到的是“broker 不支持 5.0”。
- 已实现的服务器义务：CONNECT/CONNACK（clean session、持久会话恢复与 Session Present、零长度客户端标识按 §3.1.3.1 分配 `iterb-auto-<n>`、同标识接管旧连接）、
  保活（Keep Alive 非零时 1.5 倍时间内收不到任何报文就按网络故障断开，`disconnect: 'keepalive-timeout'`）、PINGREQ/PINGRESP、SUBSCRIBE/SUBACK（`+` / `#` 通配符，授予请求的 QoS，不合 §4.7 的过滤器回 `0x80`；`$` 开头的主题不被首级通配符匹配）、UNSUBSCRIBE、
  PUBLISH QoS 0 / 1（PUBACK）/ 2（PUBREC/PUBREL/PUBCOMP，两个方向，入站按 §4.3.3 方法 A 不重复分发）、保留消息（新订阅收到 RETAIN 1，零长度负载删除）、遗嘱（网络断开、保活超时、协议违规、被接管、局域网撤下时发布，DISCONNECT 时丢弃）、
  离线持久会话的 QoS 1/2 排队（每会话至多 1000 条，超出的计入 `dropped.queued`；QoS 0 不存）与重连时重发未确认消息（DUP 1）。违反规范的报文按 §4.8 关闭网络连接，原因与章节进 `violations`。
- **不做的：** TLS（8883 或 broker 端口上的 ClientHello）照旧只记 `tls` 后 RST，没有证书体系不伪造握手；声明了 broker 时 8883 上的连接被接受，只为记下 SNI（`connections` 结局 `'tls-refused'`），首段不是 TLS 就是 `'unanswered'`（`http` 也声明了时 8883 与其他端口一样是 HTTP 虚拟主机）。
  WebSocket 上的 MQTT（HTTP Upgrade）不在 broker 里：它是 HTTP 请求，按 `http` 的规则 404 或拒绝。共享订阅、`$SYS` 主题、桥接与 ACL 不建模。
- **向 broker 发布（场景里的外部客户端）。** 定时刺激或 `control.send`：`{device: <wifi-ap>, action: 'mqtt-publish', topic, payload? | base64?, qos?: 0, retain?: false}`。`payload` 按 UTF-8 发送，二进制用 `base64`（二选一，都不给是空负载）；
  `topic` 必须是合法主题名（不含通配符）。broker 像收到一个客户端的 PUBLISH 一样记录、保留、按订阅分发给固件（QoS 取消息与订阅授予值的较小者）；记录的 `clientId: null`、`via: 'action'`。没声明 broker 的 `wifi-ap` 上用这个动作是 `SIM_CIRCUIT_INVALID`。
- **注入断线。** 定时刺激或 `control.send` 可发送 `{device: <wifi-ap>, action: 'mqtt-disconnect', clientId?}`。broker 复位匹配的在线 TCP 连接，触发遗嘱并保留持久会话，监听端口与 Wi-Fi 维持运行。省略 `clientId` 时断开全部在线 MQTT 客户端。`mqtt-disconnect` 事件的 `reason` 为 `scenario`，`mqtt-disconnect-action` 汇报实际断开的数量。

`state.mqtt`（没声明 broker 时为 `null`）：

```
{ address, port, auth: 'anonymous' | 'users',
  clients: [{clientId, connected, user, protocol: 'mqtt-3.1.1' | 'mqtt-3.1', cleanSession, keepAlive, connects, pings, will: {topic, qos, retain} | null,
             disconnect: null | 'client' | 'network' | 'keepalive-timeout' | 'protocol-error' | 'taken-over' | 'lan-down' | 'scenario'}],
  subscriptions: [{clientId, filter, qos}],                                  // 当前的订阅（会话里的）
  connects:  [{at, clientId, user, protocol, level, returnCode, accepted, sessionPresent, assigned?, reason?}],   // 每次 CONNECT，含被拒的
  published: [{at, clientId, via: 'client' | 'will' | 'action', topic, payload, base64?, bytes, truncated, qos, retain}],  // broker 收到的应用消息
  delivered: [{at, clientId, topic, payload, base64?, bytes, truncated, qos, retain, packetId?, acked?}],          // broker 发给客户端的
  topics: {<主题>: {count, last}},                                         // 每个主题收到的条数（精确，不受 history 截断）与最后一条（published 的条目）
  retained: {<主题>: {payload, base64?, bytes, truncated, qos, at, clientId}},
  violations: [{at, clientId, reason, section}],
  dropped: {published, delivered, connects, violations, queued} }           // 历史列表超过 history 时丢掉的最早条数；queued：离线排队超限丢弃的消息
```

- `at` 是仿真微秒。负载整段是合法 UTF-8 时 `payload` 是文本，否则 `payload: null` 并给 `base64`；只保存前 `payloadLimit` 字节（文本截在字符边界），`bytes` 是原长，`truncated` 表示被截短。
- `delivered[].acked`：QoS 1 收到 PUBACK、QoS 2 收到 PUBCOMP 后为 `true`；QoS 0 没有这个字段。`connections[]` 里 broker 应答的连接 `outcome: 'mqtt'`。
- 断言写法：路径按点号分段，主题里的 `/` 不影响，例如 `{device: 'net', path: 'mqtt.topics.home/esp/telemetry.count', min: 3}`、`{device: 'net', path: 'mqtt.retained.home/esp/state.payload', equals: 'on'}`、
  `{device: 'net', path: 'mqtt.clients.0.connected', equals: true}`；“固件收到命令后有反应”用 `mqtt-publish` 刺激 + 引脚 / 设备断言（`mode: 'ever'` 的时间窗），或比较 `delivered` 与之后 `published` 的 `at`。主题名里带 `.` 的路径到不了，改用 `published[]` 判断。
- **还没出现的主题**：`state.mqtt.topics` 与 `state.mqtt.retained` 只列收到过消息（有保留消息）的主题，但断言与探针按同一口径读缺的键：没人发布过的主题 `mqtt.topics.<主题>` 读作 `{count: 0, last: null}`（`.count` 是 0，`.last`、`.last.payload` 等都是 `null`），没有保留消息的主题 `mqtt.retained.<主题>` 读作 `null`（`.payload` 也是 `null`）。点值断言（`at` / 结束时）、时间窗断言（`always` / `never` / `ever` / `changes`）与探针都一样，所以“从没人发布”可以写 `{mode: 'always', equals: 0}`，中途才发布的主题在发布那一刻变成 1（`firstAt` 就是发布时刻：`mqtt-publish` 事件在主题表与保留表更新之后才发）。没声明 broker 时 `mqtt` 是 `null`，这些路径照旧读不到（不是 0）。这条口径来自设备目录里观测项的 `absent`（见 §19 `observations`）。

**没有模型的对端（没声明 broker 时的 MQTT 等）。** 没有 broker 时虚拟主机只说 HTTP。接受了的连接上，固件先发的字节既不是 HTTP 请求行的开头（RFC 9112 §3：token 方法 + 空格）也不是 TLS ClientHello 的开头，
这条连接的 `outcome` 就是 `'unanswered'`，然后 RST（固件看到连接失败，不会对着永不回话的对端空等）。记录带：

- `protocol`：从首段字节认得出的协议，认不出为 `null`（不猜）。目前认 `'mqtt'`：MQTT CONNECT，固定头 `0x10`、剩余长度、协议名 `"MQTT"` 且级别 4（3.1.1）或 5（5.0），或 `"MQIsdp"` 且级别 3（3.1）。看到它就说明“声明 `mqtt` 就能验证这段行为”。
- 请求头齐了、但带 `Upgrade` 头（RFC 9110 §7.8，例如 WebSocket 客户端的 `Upgrade: websocket`）：虚拟主机没有被要求的协议的模型，同样记 `'unanswered'` 后 RST，`protocol` 是要求的协议名（小写，如 `'websocket'`），不拿声明的 `http` 应答冒充该协议的服务器（`http` 里也不记这条请求）。
- `bytes`：作出结论时固件在这条连接上发了多少字节；`head`：其中前 32 字节的 base64（够放下协议固定头与可变头开头，不带后面的客户端 ID、用户名口令、消息体）。

`http` 为空时（broker 端口与声明了 broker 时的 8883 之外）任何 SYN 都 RST，`outcome: 'refused'`；`to` 里就是目标 IP 与端口。UDP 记录带 `answered`：DNS（53）、NTP（123，`ntp` 开着时）以外，只有 `udpEcho` 里的端口有应答。

宿主统一读 `connections` 的 `outcome`：`'tls-refused'`（TLS，SNI 在 `tls`）、`'unanswered'`、`'refused'` 都是“固件在找一个仿真里没有的对端”，`'http'` 是虚拟主机应答了，`'mqtt'` 是虚拟 broker 接下了（之后怎样看 `state.mqtt`）；
结束时仍是 `'open'` 的连接，固件建连后没有发出可判定的字节（服务器先说话的协议、或请求还没发完）。`udp` 里 `answered: false` 的报文同理没人应答。

**`state`（`devices.<id>.state`）：**

```
{ ssid, auth, station: {mac, ip} | null, frames: {fromStation, toStation}, arp, icmp, tcpConnections,
  ntp: {address, time} | null,
  dns: [{name, answer}],                                     // answer 为 null 即 NXDOMAIN
  ntpRequests: [{to, name?, version, mode, answered, time?}], // time：应答里的 UTC（ISO）
  connections: [{to, name?, outcome: 'refused' | 'open' | 'http' | 'mqtt' | 'tls-refused' | 'unanswered',
                 protocol?, bytes?, head?}],               // 后三项只在 'unanswered' 上：protocol 'mqtt' | null，head 是首段前 32 字节的 base64
  http: [{host, method, path, status, body?, bodyBytes?, truncated?}],
  requests: [{id?, at, to, method, path, outcome, status, statusText, headers, body, bodyBytes, truncated, doneUs}],
  tls: [{to, name?, sni, answered: false}],
  udp: [{to, bytes, data, answered}],                      // answered：有没有应答（只有 udpEcho 端口回显）
  mqtt: {...} | null }                                     // 虚拟 broker，见上
```

`to` 是 `"IP:端口"`；`name` 是固件解析到这个 IP 时用的域名（经虚拟 DNS 得到的地址才有）。同名事件 `ntp` / `tls` / `connections` 在发生时发出（`connections` 事件是 SYN 时的结局，`state` 里是最终结局）。

**向固件网页发请求。** 定时刺激或 `control.send` 可以发送 `{device: <wifi-ap>, action: 'request', id?, method?, path?, host?, port?, headers?, auth?, body?, timeout?, bodyLimit?}`。
客户端在虚拟 LAN 内主动建立 TCP 连接，固件的 WebServer/HTTP handler 实际执行，响应来自固件；与参数 `http`（固件作为客户端访问虚拟服务器）方向相反。

- 缺省 `method: 'GET'`、`path: '/'`、`port: 80`、`bodyLimit: 4096`；`host` 缺省为已关联站点的 IP，也可指定 IPv4。`path` 是含查询字符串的路径（空格需百分号编码），不接受完整 URL。
- `headers` 是字符串值的对象，按不区分大小写的头名覆盖缺省 Host/Connection/Content-Length；`auth: {user, password}` 生成 Basic Authorization。`body` 按 UTF-8 发送，Content-Length 按字节计。
- `timeout` 可给正毫秒数或 `"2s"` 等时长；省略时不猜超时，仿真结束未完成仍为 `pending`。`bodyLimit` 是保存的正文上限（字节），不影响传输；响应正文按 UTF-8 解码，不解压 Content-Encoding。
- `state.requests[]` 与完成时的 `request` 事件：`{id?, at, to, method, path, outcome, status, statusText, headers, body, bodyBytes, truncated, doneUs}`。`at`/`doneUs` 是仿真微秒，头名小写。`bodyBytes` 为收到并解码 HTTP 分块后的正文长度，`truncated` 表示结果被 bodyLimit 截短。
- `outcome`: `response`（完整 HTTP 响应，包含 4xx/5xx）、`refused`（建连被 RST）、`reset`、`timeout`、`no-station`（尚未观察到固件 IP/MAC）、`malformed`（无效或不支持的 HTTP framing）、`incomplete`（正文未齐就 FIN）、`pending`。没有响应时 status/statusText 为 null，body 为空，doneUs 未完成时为 null；断电使在途请求为 reset。
- 支持 Content-Length、chunked、关闭定界响应与 HEAD，跳过 1xx 临时响应。只支持明文 HTTP，不支持 TLS、协议升级、自动重定向、cookie 会话或真实互联网访问。链路本身不丢帧；请求与 FIN 的重传同下一条。
- 反方向（固件当客户端连虚拟主机或 broker）的 TCP 由虚拟局域网被动打开：HTTP 应答与 broker 发出的字节走同一条发送路径，按固件 SYN 里的 MSS（没带为 536）分段、在途字节不超过固件通告的接收窗口，窗口为 0 时停发等窗口更新（同一定时器到点发 1 字节窗口探测）。虚拟链路本身不丢帧，但固件的 TCP 栈会丢窗口内的段（lwIP 在上一段还交不给应用时丢掉新到的数据段、不确认），所以虚拟主机与局域网客户端按 RFC 6298 重传：RTO 取下限 1 s（虚拟局域网的 RTT 远小于 1 s），超时从最早未确认的字节重发，再超时加倍（上限 60 s），确认了新数据回到 1 s。重传让固件多等一个 RTO，与真实网络上同样的丢段一致。
- 这条链路是**固件 STA（或 `esp-at` 模组）连虚拟 wifi-ap**：`wifi-ap` 的 `request` 发给连在虚拟热点上的站点。只开固件 softAP 的程序不在这个局域网上，`wifi-ap` 的请求仍如实得到 `no-station`；“手机连固件自己的热点开网页”用 §16.4 的 `wifi-client`（虚拟手机）。无 wifi 能力的引擎、电路里也没有 `esp-at` 时仍按设备能力门禁报不支持。

### 16.2 结果 `radio`：固件用了哪些射频、连了谁、成没成

ESP32 族的仿真结果都带 `radio`（其他芯片没有）：

```
radio: {
  linked: [{ use: 'wifi' | 'wifi-softap' | 'esp-now' | 'ble' | 'bt-classic' | 'bt-hci' | 'sntp' | 'tls', symbols: [...] }],
  wifi: { observable: true, credentials, station, softAp, virtualAps } | { observable: false, reason }
}
```

- `linked`：读 ELF 得到，**不接电路也有**。符号在 ELF 里 = 固件链进了这条路径（`--gc-sections` 已去掉没被调用的）；它说“链进了”，不说“运行时用了”。
  Arduino 的 `WiFi.begin` 会随 WiFi 库一起链进来（只开软 AP 的固件里也有），所以 STA 不单列，看 `wifi.station`。
  蓝牙分三条：`ble` = LE 主机（NimBLE 的 `nimble_port_init`，Bluedroid 的 LE GAP/GATT 注册——Arduino BLE 库在两种主机上都走这里）；`bt-classic` = 经典蓝牙 BR/EDR
  （Bluedroid 的 `esp_bt_gap_register_callback`、`esp_spp_init` / `esp_spp_enhanced_init`、A2DP、AVRCP、HFP、HID、L2CAP 的初始化；Arduino `BluetoothSerial` 就是它）；
  `bt-hci` = 只初始化控制器、没有 Bluedroid / NimBLE 主机（固件自己经 VHCI 说 HCI）。`esp_bluedroid_init` 本身不再算 `ble`：经典蓝牙同样经过它。
- **经典蓝牙没有模型（`bt-classic`）。** 虚拟蓝牙控制器只有 LE（§16.3），没有 BR/EDR 对端：查询、配对、SPP / A2DP 连接与数据都无法验证，等客户端的固件永远等不到。
  `linked` 有 `bt-classic` 时结果的 `warnings` 一定有一条 `{driver: 'bt-classic', symbols, message}`（不接电路也有）；接了电路时 `message` 另列出虚拟控制器这次以 Unknown HCI Command 拒绝的 BR/EDR 命令
  （如 `Write_Scan_Enable (0x0c1a)×2`、`Write_Class_Of_Device (0x0c24)×1`），没接电路时说明控制器的应答没有被观察到。宿主应把它报成“经典蓝牙在仿真里没有对端，这部分无法验证”，不要报成固件问题。
  经典 ESP32 跑在 QEMU（墙钟）上，BLE 在那里经同一个虚拟控制器可用（Bluedroid）；ESP32-S3 / C3 等硅片没有 BR/EDR，`BluetoothSerial` 在这些板上编译不过（库头文件按 `CONFIG_BT_CLASSIC_ENABLED` 不提供该类），这是正确结果。
- `wifi`：固件替身上报的运行时事实，**只有接了电路、且固件用的是 Arduino WiFi 库时才有**（替身只在仿真变体里链接；观察入口只在 `WiFi.h` 被库发现选中时编进来，
  否则会把 Wi-Fi 驱动链进不用 Wi-Fi 的固件）。看不到时 `{observable: false, reason, virtualAps?}`：不接电路，或固件不经 Arduino WiFi 库直接调 `esp_wifi_*`：

| 字段 | 内容 |
| --- | --- |
| `credentials` | `[{interface: 'sta' \| 'ap', ssid, password, auth, unchanged, us, source?, wifiAp?, matches?}]`：固件交给驱动的凭据（`esp_wifi_set_config`，`WiFi.begin` / `WiFi.softAP` 都经过它），连续相同的只记一次。`auth`：STA 是认证门槛（`threshold.authmode`），AP 是软 AP 的认证方式，取 IDF `wifi_auth_mode_t` 名字的小写（`open`、`wpa2-psk`、`wpa2-wpa3-psk`、`wpa3-psk`……） |
| `credentials[].unchanged` | 交给驱动的凭据与驱动当前配置相同（`WiFi.begin()` 不带参数时把存储里的配置原样交回就是这样） |
| `credentials[].source` | 仅 STA：`'stored'` = 驱动当前配置原样交回、且正是预置进存储的那套（固件用的是存储凭据）；`'firmware'` = 固件自己给的。固件字面量恰好与预置值相同时无从区分，记为 `'stored'` |
| `credentials[].wifiAp` | 仅 STA：能让这个固件连上的 `wifi-ap` 参数 `{ssid, password, auth}`，可以原样合进电路的 `wifi-ap`；门槛是企业级 / WAPI / OWE 等 `wifi-ap` 不模型化的方式时为 `null` |
| `credentials[].matches` | 仅 STA：SSID 相同且口令对得上（`open` 热点要求固件不带口令）的 `wifi-ap` 设备 id；空数组 = 电路里没有它要连的热点 |
| `station` | `{started, attempts, ip}`：`attempts` 是驱动发出的关联结果 `[{ssid, ok, channel?, auth?, reason?, reasonCode?, count, firstUs, lastUs}]`，连续相同的结果（重连循环）合成一条带次数；`reason` 是 IDF `wifi_err_reason_t` 的名字（`NO_AP_FOUND`、`AUTH_FAIL`、`4WAY_HANDSHAKE_TIMEOUT`、`HANDSHAKE_TIMEOUT`……，表外为 `REASON_<n>`）；`ip` 是当前拿到的地址，断开后为 `null` |
| `softAp` | `{started, active, ssid, stations: [mac…]}`：固件自己开过软 AP（`WIFI_EVENT_AP_START`；配网门户就是这种）、结束时是否还开着（`WIFI_EVENT_AP_STOP`）、热点名（固件交给驱动的非空 AP SSID；关门户时清配置给的空 SSID 不算）与完成握手连上它的站点（`WIFI_EVENT_AP_STACONNECTED`，口令错的站点不在这里）。esp-emu 的内建客户端在固件开软 AP 后总会尝试加入（口令是电路给模拟器的那份，见 §16.4），所以接了电路时这里常有一个 `02:e5:…` 的站点，不说明有真实手机 |
| `stored` | 预置进存储的凭据：`{seeded: true, device, ssid, auth, partition: {label, offset}}`，没预置时 `{seeded: false}` |
| `virtualAps` | 电路里的 `wifi-ap`：`[{device, ssid, password, auth}]` |

宿主用法：

- **如实报告。** `credentials` 里 STA 的 `matches` 为空 → “固件尝试连接 SSID=`ssid`，虚拟热点 SSID=`virtualAps[].ssid`，不匹配”；`station.attempts` 给出驱动自己的原因码（SSID 不在 → `NO_AP_FOUND`，口令错 → 握手超时 / `AUTH_FAIL` 一类）。
  `credentials` 为空而 `linked` 有 `wifi`：固件链进了 Wi-Fi 但这次运行没走到配置凭据。`linked` 没有 `wifi` / `ble` / `esp-now`：固件不用射频，不必造网络输入。
- **配网门户。** `softAp.started` 为真而 `station` 没连上：固件开了配网热点（如 WiFiManager 的门户，热点名在 `softAp.ssid`），说明它没有可用的存储凭据（`stored.seeded` 为假，或存储凭据连不上）。
- **按固件配热点。** 仿真网络是测试网络，不改固件：先跑一次拿到 `credentials[].wifiAp`，把它合进电路的 `wifi-ap`（`{...ap, ...wifiAp}`）再跑。凭据是固件在 `setup()` 里交给驱动的，所以第一次只需跑到 `credentials` 出现（通常几百毫秒仿真时间，可用 `until` 或 `signal` 提前结束）。
- **TLS / 外网。** `tls` 记录说明“固件发起了 TLS 连接到 `to`（SNI = `sni`）”，iterb 不应答；`dns` 里 `answer: null` 的名字是电路没声明的外网主机。
- **没有模型的对端。** `devices.<wifi-ap>.state.connections[]` 里 `outcome` 为 `'unanswered'`（带 `protocol`，如 `'mqtt'`）、`'refused'` 或 `'tls-refused'`，以及 `udp[]` 里 `answered: false` 的记录，
  都说明固件在等一个仿真里没有的对端（§16.1）：这部分行为无法验证，“没观测到变化”不能算成项目问题。`protocol: 'mqtt'` 的 `unanswered` 可以补上：在 `wifi-ap` 上声明 `mqtt`（端口取记录 `to` 里的端口）再跑。

### 16.3 蓝牙：虚拟 LE 控制器与对端（`ble-central`、`ble-peripheral`）

`ble-central` 读取长属性时按协商的 ATT MTU 续读，成功后只发一次 `read` 并保存完整值。写入超过 `MTU − 3` 的值时，通过 Prepare Write 分段并校验回包，再执行写入。回包不符会取消准备写。属性上限为 512 字节。ATT 拒绝或回包异常时，`state.failures` 会记录 `BLE_ATT_ERROR`，协议拒绝会附 `attCode` 和 `opcode`。

`ble-peripheral` 在 Execute Write 时校验整批准备片段。偏移或长度无效会丢弃整批，成功时先提交所有属性再发出写入事件。

**控制器。** ESP32 / S3 / C3 接电路时，固件的蓝牙主机（NimBLE、Bluedroid）保持真实，HCI 由主机侧的虚拟控制器回答（Bluetooth Core Spec Vol 4 Part E）。它是**只有 LE 的控制器**：
LMP 特性第 0 页只置 “BR/EDR Not Supported” 与 “LE Supported (Controller)”，`Read_Local_Supported_Commands` 由同一张命令表算出；BR/EDR 命令与厂商命令一律 Unknown HCI Command（Link Control 组按规范以 Command Status 形态），
不装作成功。事件按固件的 Event Mask / LE Event Mask 过滤；HCI Reset 与芯片冷启动清掉连接、扫描与过滤列表。一个控制器可同时挂多个对端（如一台 `ble-central` 手机连固件的广播、一台 `ble-peripheral` 被固件连接）：
每个对端最多一条连接，句柄从 `0x0040` 起按建立顺序分配，ACL 按句柄路由。

**`ble-peripheral`：固件做中心 / 扫描者时的对端。** 参数：

| 参数 | 缺省 | 含义 |
| --- | --- | --- |
| `address` / `addressType` | `"c0:de:00:00:00:01"` / `'random'` | 设备地址（最高字节在前）与类型 `'public'` \| `'random'` |
| `name` / `nameIn` | `"iterb-peripheral"` / `'advertising'` | 本地名字（`null` = 不带）；放在广播里还是扫描响应里（`'scan-response'`，主动扫描才拿得到） |
| `advertising` / `connectable` | `true` / `true` | 是否广播；可连接 = ADV_IND，否则有扫描响应时 ADV_SCAN_IND、没有时 ADV_NONCONN_IND |
| `interval` | `100` | 广播间隔 ms（20..10240），每次另加 0..10 ms 的 advDelay（Vol 6 Part B §4.4.2.2.1；按地址播种的确定序列，同一电路每次相同） |
| `rssi` | `-60` | 固件在广播报告里看到的 RSSI（dBm，-127..20） |
| `flags` / `advertisedServices` / `txPower` / `serviceData` / `manufacturerData` | `6` / `[]` / `null` / `[]` / `null` | 按 AD 结构组合广播：Flags 字节（`null` 不带）、服务 UUID 列表、TX Power Level、16 位服务数据 `[{uuid, data: hex}]`（Eddystone 用 `feaa`）、厂商数据（hex，小端公司 ID 在前，iBeacon 为 `4c000215…`） |
| `advertisingData` / `scanResponseData` | `null` | 原样给出的广播 / 扫描响应字节（hex），给了就不用上面的字段，任意布局都能表达 |
| `gatt` | `[]` | GATT 表：`[{uuid, characteristics: [{uuid, properties: ['read' \| 'write' \| 'write-without-response' \| 'notify' \| 'indicate' \| 'broadcast'], text? \| data?, descriptors?: [{uuid, text? \| data?}]}]}]` |

广播或扫描响应超过 31 字节、UUID 不合法、属性名不认识、自己声明 CCCD（有 notify / indicate 时自动加）、值超过 512 字节，都在运行前以 `SIM_CIRCUIT_INVALID` 失败。
`set` 可改 `name`、`rssi`、`advertising`、`connectable`、`interval`、`manufacturerData`、`txPower`（改完同样检查 31 字节）。

- **扫描。** 广播事件只在固件扫描（`LE_Set_Scan_Enable`）且落在扫描窗口里时成为 LE Advertising Report；过滤策略 1/3 只报过滤接受列表里的地址；重复过滤开着时同一地址的广播与扫描响应各报一次；
  主动扫描遇到可扫描的广播另报一条扫描响应。固件不扫描时什么都收不到。
- **连接。** 固件的 `LE_Create_Connection` 指向本设备地址（或过滤接受列表）时，下一次落在发起窗口里的可连接广播建立连接（固件是中心，连接间隔取固件给的最大值）；连接期间不广播（传统广播），断开后恢复。
- **GATT 服务器。** 句柄从 1 连续分配：服务声明 → 每个特征的声明、值、CCCD、声明的描述符（`state.attributes` 与 `ble-central` 同形）。支持 Exchange MTU（服务器 247）、Find Information、Find By Type Value、
  Read By Type、Read、Read Blob、Read By Group Type（主服务）、Write、Write Command、Prepare / Execute Write、Handle Value Confirmation；读写按特征属性执行，错误码按 Vol 3 Part F 表 3.4
  （Invalid Handle、Read / Write Not Permitted、Invalid Attribute Value Length、Attribute Not Found、Unsupported Group Type）。订阅每条连接重来（未绑定客户端）。
- **不建模（`unmodeled`，§9.1）。** 配对 / 加密：SMP Pairing Request 回 Pairing Not Supported（真外设可能接受配对）；Read Multiple、签名写等其余 ATT 请求回 Request Not Supported。计数进 `state.unmodeled`，并发 `unmodeled` 事件。
- **动作。** `value {uuid | handle, text | data}` 静默改值（之后的读读到它）；`notify {uuid | handle, text? | data?}` 改值并按 CCCD 发通知或指示（同一时刻只有一个未确认的指示）；`disconnect` 由外设断开。
  `uuid` / `handle`（特征值句柄）必须在 `gatt` 里、`notify` 的特征要有 notify 或 indicate，否则运行前失败。
- **`state`。** `advertising {enabled, type, address, addressType, name, rssi, intervalMs, data, scanResponse}`（data 为 hex）、`advertisingEvents`（发出的广播事件数）、`reported`（成为固件广播报告的次数）、`scanResponses`（回过的扫描请求数）、
  `connected`、`central {handle, intervalMs, latency, timeoutMs}`、`connections`、`mtu`、`services[].characteristics[] {uuid, handle, declaration, properties, value(base64), cccd, subscribed {notify, indicate}, reads, writes, descriptors}`、`attributes`，
  记录：`reads [{us, uuid, handle}]`、`writes [{us, uuid, handle, value, withResponse}]`、`subscriptions [{us, uuid, handle, cccd, notify, indicate}]`、`notifications [{us, uuid, handle, value, sent, via: 'notification' | 'indication' | null, reason?: 'not-connected' | 'not-subscribed' | 'indication-pending'}]`，
  `log`、`failures`、`unmodeled`。宿主判断“固件读到了 / 写对了 / 订阅了”看这些记录；`notifications[].sent: false` 说明场景推送时固件还没订阅，不是外设坏了。

### 16.4 `wifi-client`：连固件自己热点的虚拟手机

“开热点、用手机网页遥控”的项目（`WiFi.softAP` + `WebServer` / `ESPAsyncWebServer` / `esp_http_server` 的小车、灯控、配网页）：电路里放一台 `wifi-client`，它像手机一样连固件的热点、从固件的 DHCP 服务器租地址，再向固件的网页服务器发 HTTP。
引擎：ESP32-C3 / S3 / C5 / C6（esp-emu，能力 `wifi-softap-peer`；C3、S3 有真实固件回归）。经典 ESP32 跑在 QEMU 上，没有 Wi-Fi 模型，`SIM_DEVICE_UNSUPPORTED`。一个电路最多一台（esp-emu 只有一个内建客户端），多了 `SIM_CIRCUIT_INVALID`。

| 参数 | 缺省 | 含义 |
| --- | --- | --- |
| `ssid` | 必填 | 要连的热点名（1..32 字节）；必须是固件交给驱动的软 AP SSID，不同就不连 |
| `password` | `""` | WPA2 口令（8..63 个可打印 ASCII），`""` = 只能连 open 热点；上电前交给模拟器 |
| `hostname` | `"iterb-phone"` | DHCP 选项 12 |

**关联按真判据。** 认证、关联与 WPA2 四次握手由 esp-emu（1.1.0 起）的内建客户端与**固件自己的认证者**完成：口令错时握手失败，固件驱动不发 `WIFI_EVENT_AP_STACONNECTED`，虚拟手机就一直没有关联；
`associated` 只在驱动报告握手完成（结果 `radio.wifi.softAp.stations` 里出现这个站点）且 SSID 相同时为真。内建客户端支持 open 与 WPA2-PSK，WPA3-SAE-only 与隐藏 SSID 的软 AP 加入不了。
esp-emu 1.1.0 / 1.2.0 的 WASM 版只有一个口令入口（`set_wifi_auth`），它同时是模拟器自己软 AP 的口令与内建客户端加入固件热点的口令：同一电路里 `wifi-ap` 与 `wifi-client` 口令不同时 `SIM_UNSUPPORTED`（`details.gap: 'esp-emu-shared-wifi-passphrase'`），分两次跑。

**地址来自固件。** 关联后虚拟手机按 RFC 2131 发 DISCOVER → 收 OFFER → 发 REQUEST → 收 ACK，应答全部来自固件 lwIP 的 DHCP 服务器（Arduino 缺省给 192.168.4.2，服务器 / 网关 192.168.4.1）；没有应答按 4 s 起加倍（上限 64 s）重发，不加随机抖动（可复现）。租约续租不模型化（一次仿真远短于租期）。
之后 ARP 解析目标（同网段直连，否则经网关，最多问 3 次）、TCP 主动打开与 HTTP 和 §16.1 的 `request` 同一套实现与语义；虚拟手机应答固件对它地址的 ARP 与 ping，固件主动连它的端口一律 RST。

**数据面（FIXME，第三方缺口的临时缓解）。** esp-emu 1.1.0 / 1.2.0 的 WASM 接口没有把内建客户端链路上的数据帧交给主机（1.2.0 的接口只多了摄像头、SD 卡与 MIPI CSI 的入口，Wi-Fi 部分没有变化）（`wifi_tx_drain` / `wifi_rx_push` 只走模拟器自己的软 AP，浏览器 NAT 报 “the guest has sent no frame yet”，客户端也不做 DHCP）。
所以数据帧在固件里由替身接在 Wi-Fi 驱动与 esp_netif 之间：固件 AP 接口发出的以太网帧原样照发并抄一份给主机，主机的帧经驱动注册的 AP 接收回调进 lwIP；替身只收已完成握手的站点的帧，没连上的客户端一帧也进不来。
DHCP、ARP、TCP、HTTP 都由固件自己的协议栈处理；省掉的是已关联站点数据帧的 802.11 封装与 CCMP 加解密。上游提供客户端链路的帧之后，数据面回到模拟器、删掉替身这一段（向 espressif/esp-emulator 的提案待提交）。

**动作 `request`。** 参数与 §16.1 相同（`id?, method?, path?, host?, port?, headers?, auth?, body?, timeout?, bodyLimit?`），`host` 缺省为租约里的 DHCP 服务器（固件软 AP 的地址）。结局在 §16.1 的基础上多两种，`no-station` 不会出现：

- `not-associated`：此刻没有关联上固件热点（原因看 `association.reason`）；`no-lease`：关联了，还没从固件租到地址。两者都在发出的那一刻定局（`doneUs = at`），`to: null`。

**`state`（`devices.<id>.state`）：**

```
{ ssid, mac,                                   // mac：关联用的站点 MAC（esp-emu 内建客户端的，没关联过为 null）
  associated,
  association: { ap: {ssid, auth, active} | null,   // 固件软 AP 此刻的事实（固件交给驱动的 SSID 与认证方式）；固件没开过软 AP 为 null
                 reason: null | 'no-ap' | 'ssid-mismatch' | 'auth-unsupported' | 'wrong-password' | 'not-yet' | 'powered-off',
                 joinedAt, leftAt },
  lease: {ip, netmask, gateway, dns, server, leaseSeconds, at} | null,
  dhcp: [{at, dir: 'out' | 'in', type: 'discover' | 'offer' | 'request' | 'ack' | 'nak', ip?, server?}],
  arp,                                         // 应答过固件的 ARP 查询次数
  frames: {toFirmware, fromFirmware},
  requests: [...] }                            // 与 §16.1 的 requests 同形
```

- `reason` 都是可核对的事实：`no-ap` 固件没开软 AP（或已停止）；`ssid-mismatch` 固件的热点名不是 `ssid`（内建客户端此时可能仍加入了固件热点，固件看得到站点，但虚拟手机不用这条链路）；`auth-unsupported` 软 AP 是内建客户端不支持的认证方式；
  `wrong-password` 加密热点且 `password` 与固件交给驱动的口令不同（握手因此失败）；`not-yet` 条件都满足、握手还没完成；`powered-off` 设备断电。
- 事件：`association {associated, ssid, mac, reason?}`（关联 / 离开时）、`dhcp`（每条报文）、`lease`（拿到地址时）、`request`（与 §16.1 同）。
- 固件重启、软 AP 停止（`WIFI_EVENT_AP_STOP`）、站点离开（`WIFI_EVENT_AP_STADISCONNECTED`）时虚拟手机离开网络：租约、ARP 缓存作废，在途请求记 `reset`；再关联时重新租地址。
- 断电（`{device, power: false}`）：虚拟手机离开网络，来电后重新租地址；esp-emu 的内建客户端在 802.11 层不会因此断开，固件看不到站点离开（与 `wifi-ap` 断电同一限制，§16.1）。
- 断言写法：`{device: 'phone', path: 'associated', equals: true}`、`{device: 'phone', path: 'lease.ip', equals: '192.168.4.2'}`、`{device: 'phone', path: 'requests.0.status', equals: 200}`；“固件收到命令后有反应”用 `request` 刺激 + 引脚 / 设备断言（如电机驱动的 `a.dutyPct`）。

## 17. 随机数种子：`seed` 与结果 `random`（ESP32 族）

**为什么需要。** 模拟器里的硬件随机数不受宿主控制：esp-emu（0.51.0 实测）新进程里第一次运行读到的每次相同，同一进程里再跑一次、或一次运行里关电再开电，读到的是另一串；QEMU（经典 ESP32）上两次运行读到的也不同（实测）。
ESP32 上 `esp_random()`、未调用 `randomSeed` 的 Arduino `random()`、以及 `randomSeed(analogRead(未接的脚))`（读到 0，而 arduino-esp32 的 `randomSeed(0)` 不生效）都走它。
宿主对同一固件跑“施加输入 / 不施加输入”两次并比较输出时，两次看到的是两串不同的随机数，差异不是输入造成的。

**怎么用。** `simulate(ctx, {…, seed})`（带不带 `artifact` 都一样；CLI `iterb sim --seed <n>`）：

- `seed` 是非负安全整数（`0` … `2^53 − 1`，JS number）。不合法（负数、小数、字符串、`null`、BigInt……）在构建之前抛 `USAGE`（`fix: '--seed 42'`）。
- 不给 `seed` 时用固定默认值 `0`：**可复现是默认行为**，宿主不必为了可复现而传种子；想让两次运行看到不同的随机数时才换种子。
- 种子是运行参数，不进构建身份：同一个 `artifact` 可以用不同种子反复运行。
- `runtimeInfo().features` 含 `'simulation.seed'` 的版本才认这个参数（更早的版本会忽略它）。

**保证什么。** ESP32 族接了电路（固件带替身）时，同一固件、同一电路与刺激、同一种子：

- esp-emu（`clock.controlled: true`）：两次运行的串口输出逐字节相同，带固件时刻的 `serialTimeline` 也相同。ESP32-C3 与 ESP32-S3 有端到端用例，ESP32-C6 手工跑过（同一种子两次相同）；C5/H2/P4 用的是同一份替身，没有单独验证。
- QEMU（经典 ESP32，`clock.controlled: false`）：固件拿到的随机数序列相同；时刻跟着宿主墙钟，不可复现。几个任务同时取数时，哪个任务拿到序列里的哪一个取决于调度先后，在墙钟上同样不保证。

**怎么实现的（宿主需要知道的部分）。** 固件替身接管 `esp_random()` 与 `esp_fill_random()`（以及 Wi-Fi 库里直接读随机数寄存器的 `hal_random`），换成一个只由种子决定的生成器（SplitMix64）：

- **每次启动一个种子。** 替身在 `setup()` 入口向主机取本次启动的种子；第 n 次启动（`boot.starts` 数到的那一次：首次上电、关电再开电、esp-emu 上固件自己重启）的种子是“以运行种子为初始状态的 SplitMix64 的第 n 个输出”。
  所以同一次运行里重启之后的随机数与重启之前不同，而整次运行（含全部重启）跑两遍仍然相同。
- **`setup()` 之前。** IDF 启动与 C++ 全局构造函数里取的随机数来自编译进替身的固定常量，与 `seed` 无关：每次启动、任何种子下都相同。
- 固件自己调 `randomSeed(非零值)` 之后的 `random()` 是 C 库的软件生成器，本来就由那个值决定，不经过这里。

**结果里的 `random`**（每次 `simulate` 都有）：

```
random: { level: 'library', via: 'hal-shim', seed: 0 }                // ESP32 族接了电路：这次运行固件的硬件随机数由 seed 决定
random: { level: 'unverifiable', seed: null, reason: '...' }           // 种子没有作用在这次运行上
```

`seed: null` 的情形：ESP32 族没给电路（固件里没有替身，随机数来自模拟器，同一进程里每次运行不同）；其余引擎（AVR 没有硬件随机数发生器，`random()` 是 C 库的软件生成器、由固件自己的 `randomSeed()` 决定；
rp2040js、Renode 上 iterb 不控制固件的随机数来源，不声明可复现）。这些情形下传了 `seed` 不报错，结果如实是 `seed: null`，另有一条 `info` 日志。

**能力声明。** `simCapabilities()` 的 `random`，宿主据此判断，不必按引擎名猜：

```js
// ESP32 族（esp-emu）
random: {
  seed: { supported: true, default: 0, requires: 'circuit', level: 'library', via: 'hal-shim', sources: ['esp_random', 'esp_fill_random', 'hal_random'] },
  reproducible: { sequence: true, timing: true }
}
// 经典 ESP32（QEMU）：reproducible: { sequence: true, timing: false, reason: 'QEMU runs on the host wall clock: …' }
// 其余：random: { seed: { supported: false, reason: '…' } }   —— 不带 reproducible，iterb 对这些引擎的随机数不作声明
```

`requires: 'circuit'`：种子只在接了电路的运行里生效（`circuit: {devices: []}` 也算，替身照样链进固件）。`sources` 是被接管的固件入口。

**不在范围内。**

- 不接电路的运行（见上）。
- 固件或库**不经上述入口、直接读随机数寄存器**（`WDEV_RND_REG` / `RNG_DATA_REG`）的代码：读到的仍是模拟器的值。arduino-esp32 3.3.12 的核心与自带库、本仓库测试用到的第三方库里没有这样的代码；
  经典 ESP32、C3、S3 的预编译 IDF 库（3.3.12）里只有 `hw_random.c`（就是 `esp_random` 本身）与 Wi-Fi 库的 `hal_random` 读它，两者都已接管。
- 二级引导程序（独立镜像，不带替身）。
- esp-emu 内建软 AP 一侧（握手里 AP 给出的随机数等）在模拟器内部，iterb 控制不了，也没有核实它是否每次相同；固件一侧的 WPA2 连网、DNS、HTTP、UDP 流程（C3、S3）实测三次运行的串口与时刻相同。
- 取种子是 `setup()` 入口的一次主机往返，占固件时间：`setup()` 的第一条语句比没有这一步时晚 37 µs（S3）/ 65 µs（C3）（实测）。
  同一构建的各次运行彼此一致；与旧版本的运行逐微秒比较时刻时要考虑这个偏移。

## 18. 深度睡眠与固件重启（ESP32 族，`level: 'library'`）

**为什么需要。** 低功耗设计（“每 30 分钟给探头通电测一次，测完 `esp_deep_sleep_start()`”）的验收窗口按固件时间算，逐条指令跑 30 分钟的睡眠既做不到也没有意义：真机深睡时 CPU 不执行代码。
esp-emu 1.2.0 起 ESP32-C3 自己能深睡：定时唤醒后深睡复位（`rst:0x5 (DSLEEP)`），RTC 内存、唤醒原因、复位原因都来自模拟的硬件（2026-11-25 实测）；1.3.0 起 C3 的深睡 GPIO 唤醒也由模拟器完成（espressif/esp-emulator#75；2026-11-29 实测：引脚到达唤醒电平的那一批里复位，唤醒原因 GPIO、RTC 计数递增）。UART 唤醒没有建模，S3 仍在入睡时中断看门狗超时（1.2.0 实测）。
更早的版本（0.51.0 实测，C3 与 S3）没有 RTC_CNTL 的睡眠状态机：IDF 的 `rtc_deep_sleep_start` 关着中断等“已入睡”中断位，中断看门狗超时 → panic → 软件复位（`rst:0xc (RTC_SW_CPU_RST)`），
`RTC_DATA_ATTR` 被引导程序按冷启动重新装载，`esp_sleep_get_wakeup_cause()` 是 `UNDEFINED`。这个崩溃循环以前在结果里没有任何结构化事实，宿主会把“崩溃后重启又测了一次”读成正常工作。

**适用范围。** esp-emu（ESP32-C3/C5/C6/H2/P4/S3）接了电路（`circuit: {devices: []}` 也算，替身照样链进固件）。C3 与 S3 有端到端用例（`test/sim/sleep.firmware.test.mjs`），C5/C6/H2/P4 用的是同一份替身与主机逻辑，没有单独验证。
经典 ESP32（QEMU 墙钟）不接管深睡，固件走 IDF 原路径；AVR、RP2040、Renode 没有这项能力。浅睡眠（`esp_light_sleep_start`）见 §18.5：只有 C3 的定时唤醒是原生的，其余如实停下。能力以 `simCapabilities().lifecycle.deepSleep` / `lightSleep` 为准；`runtimeInfo().features` 含 `'simulation.deepSleep'` 与 `'simulation.restarts'` 的版本才有本节的字段，§18.5 的浅睡字段（`lightSleeps`、`light-sleep` 事件、`'light-sleep-unsupported'`）要 `'simulation.lightSleep'`。

### 18.1 快进：什么时候跳、跳的时候世界怎么走

固件替身接管 `esp_deep_sleep_start` / `esp_deep_sleep` / `esp_deep_sleep_try` / `esp_deep_sleep_try_to_start`，入睡时把唤醒源报给主机，由主机决定这次睡眠谁来做：

- **原生睡眠**（`deepSleeps[].native: true`）：这块芯片上配的唤醒源全都由模拟器建模（esp-emu 1.3.0：ESP32-C3 的定时唤醒与 GPIO 唤醒；一个唤醒源也没配也算；GPIO 唤醒时记录的 `wake` 是复位那一刻满足电平的源与脚），入口又是不会返回的 `esp_deep_sleep_start` / `esp_deep_sleep`。
  固件走 IDF 原路径真的入睡，模拟器按 RTC 定时器叫醒芯片并深睡复位：ROM 打印 `rst:0x5 (DSLEEP)`，`RTC_DATA_ATTR` / `RTC_NOINIT_ATTR`、唤醒原因、`esp_reset_reason()` 都是模拟的硬件给的，唤醒桩与 `esp_deep_sleep_register_hook` 的回调照常运行。
  唤醒时刻由模拟器的 RTC 决定：IDF 按自己校准的慢时钟周期把定时换算成 RTC 节拍，C3 上一次 30 分钟的睡眠实测长约 107 ms（约 60 ppm），不是恰好等于定时；`wakeAtUs` 仍是入睡时刻 + 定时（预计），`toUs` 是实际唤醒。
  睡着时运行循环同样按事件推进，模拟器每次请求最多走 400 万周期（C3 25 ms，30 分钟约 7 万次调用、墙钟零点几秒），请求停在批网格上，唤醒落点与刺激、观测怎么切无关。
  入睡路径上固件 panic 了（IDF 进不了睡眠时 `abort()`）不是唤醒：这次睡眠以 `wake: {source: 'panic'}` 结束，`boot.restarts` 里是一次 panic 的固件重启。
- **主机接管**（`native: false`）：其余情况——S3、C5、C6、H2、P4 上的任何深睡，C3 上配了深睡 GPIO 唤醒，或入口是 `esp_deep_sleep_try*`（睡眠被拒绝时会返回）。见下文与 §18.4 的临时缓解。

主机接管时入睡后：

- CPU 停住（引擎不再执行任何一批指令），运行循环不再按 3 ms 时间片切，直接走到下一个定时器——刺激、设备自己的定时器、断言与探针的采样点、定时唤醒——或运行终点。
  每一个定时器仍在它自己的时刻、按同一时刻的 PHASE 次序（§6）触发：睡眠中到期的刺激照样生效，时间窗断言照样按 `every` 采样，探针照样记值，设备事件照样发出；省掉的只是 CPU 的空转。
  设备模型的时间推进本来就只经端口定时器与当前时刻，没有需要另外“跨段推进”的状态。离线用例把同一段睡眠按快进与逐片推进各跑一次，检查、探针、设备状态、事件逐项相同。
- 入睡时刻是固件发出睡眠请求的那一批的网格点（§4.1 `clock`：这次启动以来固件周期数的 4000 整数倍，请求之后最多一批：C3 25 µs、S3 16.7 µs 以内），只由固件自己的周期数决定，不随探针、断言等定时器移动；唤醒后网格从唤醒时刻重新起算。

唤醒规则（按事实决定，不盲跳）：

| 唤醒源 | 规则 |
| --- | --- |
| `timer`（`esp_sleep_enable_timer_wakeup`） | 主机接管：入睡时刻 + 固件给的微秒数，排成一个定时器，准时唤醒；原生睡眠：模拟器的 RTC 定时器到点时唤醒（见上） |
| `ext0`（S3）、`ext1`（S3、C5、C6、H2、P4）、`gpio`（深睡 GPIO 唤醒：C3 的 GPIO0–5、C5、C6、P4） | 电平唤醒：入睡时与之后每一次引脚电平变化都按固件的配置判一次（ext1 是 any；经典 ESP32 的 ALL_LOW 是 all），满足就在那一刻唤醒（入睡时已满足 = 立即唤醒，与真机一致）；浮空（电平 `null`）不满足任何条件 |
| `touch` | `inert`：这个世界里没有能改变触摸电容的设备，不可能触发；定时唤醒照常 |
| `ulp`（ULP / LP 核） | 不建模：协处理器程序在睡眠中运行，醒来的时刻不可知。**不快进、不猜**：运行停在入睡那一刻，`stoppedBy: 'deep-sleep-unmodelled-wake'`，该条 `fastForward: false`，之后的断言是 `CHECK_NOT_REACHED` |

浅睡专用的唤醒源（UART、Wi-Fi、BT、`esp_sleep_enable_gpio_wakeup`）在深睡里本来就不起作用，不参与。一个唤醒源也没配：一直睡到运行结束或关电（与真机一致）。

### 18.2 睡眠中与唤醒后

- **引脚**：深睡中保持的脚驱动不变；唤醒源的脚只留上下拉；其余 MCU 驱动与上下拉全部释放（高阻，电平看外部）。LEDC / RMT 波形在入睡时停下。
  哪些脚在深睡中保持按 IDF `gpio.h` 的说明：C5/C6/H2/P4（单脚深睡保持）`gpio_hold_en` 即可；ESP32/S3/C3 的数字脚要另调 `gpio_deep_sleep_hold_en()`，RTC 脚（S3 的 GPIO0–21）`gpio_hold_en` 即可。
  **C3 没有 RTC 脚：只调 `gpio_hold_en`、不调 `gpio_deep_sleep_hold_en` 的脚在深睡中不保持**（真实基准的盆栽固件就是这样，蜂鸣器与探头电源脚睡眠中高阻）。
  保持期间固件的 `pinMode` / `digitalWrite` 不改变那只脚，`gpio_hold_dis` 时按当时的配置落定；固件自己复位不解除保持，关电解除。
- **唤醒 = 复位**：固件从头启动（`setup()` 再执行一次，`boot.starts` 加一），主 RAM 由启动过程重建（普通全局变量回到初值），Flash 保留（NVS、文件系统照旧），
  `RTC_DATA_ATTR` / `RTC_NOINIT_ATTR` 等 RTC 段保留（全局构造函数之前已恢复），`esp_sleep_get_wakeup_cause()`（及 `esp_sleep_get_wakeup_causes`、`esp_sleep_get_ext1_wakeup_status`、`esp_sleep_get_gpio_wakeup_status`）返回真实的唤醒源，
  `esp_reset_reason()` 返回 `ESP_RST_DEEPSLEEP`。`millis()` 从 0 开始，宿主的虚拟时钟连续。唤醒后仍保持的脚（S3 的 RTC 脚、单脚保持的芯片）继续锁住，只在深睡中保持的数字脚复位成默认。
- **关电**：RTC 域一起掉电，进行中的睡眠结束（`wake: {source: 'power-off'}`），RTC 段丢弃，下一次上电是冷启动。

### 18.3 结果与事件

```js
sleep: {
  level: 'library', via: 'hal-shim',
  deepSleeps: [{
    fromUs, toUs,            // 入睡与唤醒的虚拟时刻（微秒）；运行结束时还在睡为 null
    timerUs, wakeAtUs,       // 固件给的定时与由此算出的唤醒时刻（没配定时为 null）
    sources: [{ source: 'timer' }, { source: 'gpio', high: ['GPIO2'], low: [], rule: 'any' }, { source: 'touch', inert: true }, { source: 'ulp', modelled: false }],
    held: ['GPIO5'],         // 深睡中保持的脚
    wake: { source: 'gpio', pins: ['GPIO2'] } | { source: 'timer' } | { source: 'power-off' } | null,
    wake: …,                 // 另有 { source: 'panic' }：原生睡眠的入睡路径上 panic（随后是一次固件重启，不是唤醒）
    fastForward: true,       // false：配了无法建模的唤醒源，运行停在这里（同时有 stoppedBy）
    native: false,           // true：模拟器自己睡、自己叫醒（esp-emu 1.3.0 的 C3 定时 / GPIO 唤醒），RTC 内存与唤醒事实来自模拟的硬件；false：主机接管（§18.4 的临时缓解）
    stoppedBy?: 'deep-sleep-unmodelled-wake'
  }],
  lightSleeps: [{            // 每次 esp_light_sleep_start（§18.5）
    fromUs, toUs,            // 入睡与返回的虚拟时刻；运行结束（或停在这里）时还在睡为 null
    timerUs, wakeAtUs,       // 同上
    sources: [{ source: 'timer', modelled: true }, { source: 'gpio', modelled: false }],
    wake: { source: 'timer' } | { source: 'power-off' } | { source: 'restart' } | { source: 'panic' } | null,
    result,                  // esp_light_sleep_start 的返回值（0 = ESP_OK），没返回为 null
    fastForward, native,     // true：模拟器自己睡、自己叫醒；false：不能如实仿真，运行停在这里
    stoppedBy?: 'light-sleep-unsupported',
    unsupported?: { gap: 'light-sleep-chip' | 'light-sleep-wake-source' | 'light-sleep-waveform' | 'light-sleep-early-wake', reason, sources?, pins? }
  }],
  sleptUs,                   // CPU 睡着的总时长（深睡与浅睡）
  awakeUs                    // CPU 实际执行的总时长（simulatedMs × 1000 ≈ sleptUs + awakeUs）
}

boot.restarts: [{
  at,                        // 仿真毫秒
  start,                     // 这次重启开始的是第几次启动（与 boot.starts 同一计数）
  cause: 'firmware' | 'deep-sleep',
  reason,                    // 'deep-sleep' | 'panic'（有 panic 事实）| 新启动报的 esp_reset_reason()：'sw'（esp_restart）、'int-wdt'、'task-wdt'、'wdt'、'brownout'… | 'unknown'（新启动没走到 setup()）
  idfReason,                 // 新启动在 setup() 入口报的 esp_reset_reason()（名字），没报到为 null
  panic,                     // 导致这次重启的 panic {at, start, core, pc, schedulerStarted, reason}，没有为 null
  wake?,                     // 深睡唤醒的唤醒源
  unexpected                 // 除 'deep-sleep' 与 'sw' 之外都是 true
}]
boot.panics: [{ at, start, core, pc, schedulerStarted, reason }]   // reason 是 IDF 的原因文字，如 'Store access fault'、'Interrupt wdt timeout on CPU0'；pc 是异常帧里出错指令的地址
```

- 事件：入睡 `deep-sleep`（`data.native` 同上）/ `light-sleep`、快进完成 `sleep-skip`（浅睡带 `light: true`）、每次重启 `firmware-restart`（§9）。
- `simCapabilities().lifecycle.deepSleep.nativeSources`：这块芯片上由模拟器自己睡眠、唤醒的唤醒源（C3 为 `['timer']`，其余芯片为 `[]`），`mitigation` 写明哪些情况仍由主机接管。
- **宿主怎么用**：按固件时间算验收预算时，`sleep.awakeUs` 是固件实际执行的时间，`sleptUs` 是快进的时间；某一步的时间区间与 `deepSleeps[i].fromUs..toUs` 相交，就是“这一步固件在睡”，期间的断言、探针如实来自睡眠中的世界。
  有 `unexpected: true` 的重启时，重启之后的状态不能当一次连续运行的证据（应判运行无效，或如实报“固件崩溃重启”）；`panic.reason` 与 `pc`（交给 addr2line）说明崩在哪。
- esp-emu 1.1.0 带 ELF 运行时缺省会拦截固件的 panic、在入口停机（espressif/esp-emulator#61）；iterb 在装 ELF 之前关掉拦截（`set_panic_intercept(false)`），
  固件自己的 panic 处理照常运行：串口里是实物会打印的 `Guru Meditation Error`（寄存器、Xtensa 上的 `Backtrace:`）与 `Rebooting...`，随后复位，`reason` 是 `'panic'`，新启动报的 `idfReason` 也是 `'panic'`，
  看门狗复位等固件设计好的恢复路径照常走下去（1.0.0 的拦截无法关闭，panic 处理函数会再进一次，串口里有 `Panic handler entered multiple times`，`idfReason` 记成 `'sw'`）。
- **模拟器停机（`fault`）**：固件处理不了、使模拟器停机的 CPU 故障（`faulted()`），运行在那一刻结束，`stoppedBy: 'fault'`，结果带
  `fault: { at, reason, pc, backtrace: [{ pc, function, file, line }], report }`——`at` 是仿真毫秒，`reason` 是 esp-emu `fault_report()` 第一行（如 `'Store access fault'`），`backtrace` 来自报告的回溯（接电路时装了 ELF，带函数名与源文件行号，无头运行不带），`report` 是报告原文；
  停机之前固件已写出的串口在结果里，之后的刺激与观测不执行（没走到的时间窗断言是 unverifiable）。这是“固件在这一刻停住了”的事实，宿主应如实报崩溃位置，不当作通过证据。
- esp-emu 1.0.0 的 ESP32-S3 把 Xtensa 的 `CPENABLE` 复位成 0，全局构造函数里用 `float`（AccelStepper、LM75 派生库的全局对象）在模拟器里第一条 FPU 指令就 `Coprocessor exception`，那时接电路的运行以 `SIM_UNSUPPORTED`（`gap: 'xtensa-cpenable-reset'`）结束。
  1.1.0 起复位值与硅片相同（0xFF，espressif/esp-emulator#60），这类固件照常进 `setup()`，这条判定已删除；之后出现的协处理器异常都是固件自己的，照常记成 panic 与重启。
- 双核芯片（经典 ESP32、S3）上在全局构造函数里 `attachInterrupt`（如 PJRC Encoder 的全局对象）：IDF 经 IPC 到目标核注册 GPIO 中断，调度器启动前 IPC 不可用，中断服务装不上，
  这次 attach 什么也没挂上——实物同样如此（arduino-esp32 #7343）。`warnings` 里有一条 `driver: 'gpio-isr'`（错误码、是否在调度器启动前），宿主据此解释“计数一直是 0”；`setup()` 里 attach 正常。

### 18.4 上游缺口与临时缓解（显式声明）

RTC 内存保留与唤醒原因本应由模拟器给出：深睡复位时复位原因是 `DEEPSLEEP_RESET`、RTC 域不复位、RTC_CNTL 的唤醒状态寄存器置位，引导程序据此不重装 RTC 段。
esp-emu 在 C3 上给出了这条路径（原生睡眠，见 §18.1：1.2.0 定时唤醒，1.3.0 加 GPIO 唤醒）；S3 仍没有（入睡时中断看门狗超时，实测），C5/C6/H2/P4 的原生路径没有验证；WASM 宿主 API 也没有写内存或“深睡复位”的入口。
**临时缓解（主机接管的睡眠，`native: false`）**：触发条件是 S3、C5、C6、H2、P4 上的任何深睡入口，C3 上配了深睡 GPIO 唤醒（`esp_deep_sleep_enable_gpio_wakeup`）或入口是 `esp_deep_sleep_try*`。替身入睡前把 RTC 段（`_rtc_{force_fast,data,bss,noinit,force_slow}`）交给主机，
唤醒后的启动在 IDF 启动的 CORE 阶段（全局构造函数之前）取回写回原地址，并接管唤醒原因 / 复位原因的入口，按主机给出的事实返回（代码里有 `FIXME`）。因此与真机不同的地方：

- ROM 打印的复位行是 `rst:0x3 (RTC_SW_SYS_RST)`，不是真机的 `rst:0x5 (DEEPSLEEP_RESET)`；不要拿这一行判断唤醒。
- `gettimeofday()` / `time()` 的 RTC 计时跨睡眠不连续（模拟器的 RTC 计数随复位从 0 开始）。
- 自定义唤醒桩（`esp_wake_deep_sleep` / `esp_set_deep_sleep_wake_stub`）不运行；`esp_deep_sleep_register_hook` 注册的回调不运行（它们在 IDF 的 `sleep_modes.c` 里是静态表）；引导程序的 `rtc_retain_mem` 保留区不搬运。
- 直接读寄存器的 `esp_rom_get_reset_reason()` / `rtc_get_reset_reason()` 看到的仍是软件复位。

**给 Espressif 的需求**：C3 浅睡 GPIO 唤醒之后 `run_until` 零前进（1.3.0，见下文浅睡）；为 S3 的 RTC_CNTL 实现深睡（`RTC_CNTL_SLEEP_EN` → 停 CPU、RTC 定时器 / EXT0 / EXT1 唤醒、`DEEPSLEEP_RESET` 复位、保留 RTC 内存、置唤醒原因寄存器），
或给 WASM 宿主一个 `deep_sleep_reset(wake_cause)` 入口与 `write_memory(addr, bytes)`。每补上一块，就把对应芯片 / 唤醒源加进 `ESPEMU_NATIVE_WAKE`（`src/sim/esp/sleep.mjs`）走原生睡眠；全部原生后删掉替身的 RTC 段搬运与唤醒事实包装，只保留入睡通知。

### 18.5 浅睡眠（`esp_light_sleep_start`）

**事实（esp-emu 1.2.0，2026-11-26 用同一份小固件实测，Arduino-ESP32 3.3.12，不接电路与接电路各一遍）：**

| 芯片 | `esp_sleep_enable_timer_wakeup` + `esp_light_sleep_start()` |
| --- | --- |
| ESP32-C3 | 返回 `ESP_OK`，`esp_sleep_get_wakeup_cause()` 为 TIMER，普通全局变量与 GPIO 输出寄存器保持、不复位（`esp_reset_reason()` 不变），`esp_timer_get_time()` / `millis()` 跨睡眠连续（IDF 按 RTC 补偿；2 s 的定时读到 1 999 556 µs，600 s 读到 599 999 654 µs），模拟器在睡眠里快进（600 s 墙钟约 3 s）。Arduino 风格 `loop()` 里每圈睡 1 s 同样成立。配了 GPIO 唤醒（`gpio_wakeup_enable` + `esp_sleep_enable_gpio_wakeup`，入睡时电平已满足）照样睡到定时器——GPIO / UART 唤醒没有建模 |
| ESP32-S3 | 不返回：CPU1 中断看门狗超时（`Interrupt wdt timeout on CPU1`），panic 复位后循环 |
| ESP32-C5 / C6 / H2 | 不返回：CPU0 中断看门狗超时，panic 复位后循环（上游发布说明称 C6 的浅睡可由 RTC 定时器与 LP 核唤醒，Arduino 固件实测不成立） |
| ESP32-P4 | 不返回：LP 看门狗复位（`rst:0x10 (CHIP_LP_WDT_RESET)`），循环 |

**接电路时的做法（与深睡的原生路径一致）**：替身接管 `esp_light_sleep_start` 与浅睡专用唤醒源的配置（`esp_sleep_enable_gpio_wakeup`、`_uart_`、`_wifi_`、`_wifi_beacon_`、`_bt_`、`_usb_` 及其 disable），入口把定时与全部已配的唤醒源报给主机：

- **原生浅睡**（`native: true`）：C3，配的唤醒源只有定时器（一个都没配也算），且主机没有还在跑的 LEDC / RMT 波形。主机回复后固件走 IDF 原实现真的浅睡，模拟器按 RTC 定时器叫醒芯片，`esp_light_sleep_start` 返回后替身报返回值与唤醒原因。
  睡眠由 `fromUs`（入口）到 `toUs`（返回）记进 `lightSleeps`，这段时间算进 `sleptUs`、不算 `awakeUs`；没有复位，`boot.restarts` 不变。引脚：浅睡不释放、不复位，MCU 驱动照旧（与真机 GPIO 在浅睡中保持输出一致）。
  睡着时运行循环按事件推进（刺激、断言、探针照常在各自时刻），模拟器每次请求最多 400 万周期，直到 入睡 + 定时 − (定时 / 1000 + 10 ms) 之前的最后一个批网格点，之后回到每批 4000 周期，唤醒与醒着的部分和逐片推进逐批相同（真实固件实测：快进与不快进的串口与记录逐字节相同）。
  唤醒时刻由模拟的 RTC 决定：C3 上 600 s 的定时实测睡 600 035 575 µs（约 +60 ppm，与深睡相同的 RTC 偏差），固件自己的 `esp_timer` 却按 IDF 校准的慢时钟补偿成 599 999 700 µs——长时间浅睡后固件时钟比宿主的虚拟时钟慢约 60 ppm，断言 `millis()` 时按 100 ppm 留余量。
  唤醒落在快进窗口里（违反上面的余量前提）时运行如实停下（`gap: 'light-sleep-early-wake'`），不交出被按睡眠大批推进过的醒着时间。
- **不能如实仿真**（`native: false`，`stoppedBy: 'light-sleep-unsupported'`）：运行停在入睡那一刻，之后的断言是 `CHECK_NOT_REACHED`，记录的 `unsupported.gap`：
  `light-sleep-chip`（S3、C5、C6、H2、P4：模拟器不从浅睡返回，`reason` 是上表的实测事实）、`light-sleep-wake-source`（C3 上还配了 GPIO / UART / Wi-Fi / BT / USB 等模拟器不建模的唤醒源，`sources` 列出它们——真机会被它叫醒，模拟器只会睡到定时器。GPIO：1.3.0 的模拟器能在引脚到达唤醒电平时叫醒芯片，但醒来后的下一次 `run_until` 一个周期也不走、也不报复位或故障，与 BROWSER.md 的约定不符，引擎不放宽零前进的判定，GPIO 仍列在这里，FIXME 见 `src/sim/esp/sleep.mjs`）、
  `light-sleep-waveform`（主机合成的 LEDC PWM / RMT 帧还在跑，`pins` 列出引脚：IDF 缺省 `LEDC_SLEEP_MODE_NO_ALIVE_NO_PD` 在浅睡中没有 LEDC 输出，主机的波形模型没有浅睡状态）。
  **不由主机假装浅睡**：停住 CPU、按事件推进再“返回”需要模拟器停住外设时钟并补偿 `esp_timer`，WASM 宿主没有这些入口，语义无法保证。
- 浅睡返回之后 `esp_sleep_get_wakeup_cause()` 等是这次浅睡的（IDF 照实给出）；主机接管的深睡唤醒那次启动里也一样，`esp_reset_reason()` 仍是深睡复位。关电结束进行中的浅睡（`wake: {source: 'power-off'}`），固件在浅睡中复位为 `restart` / `panic`。
- 不接电路时没有替身：C3 的定时浅睡照样原生运行，但没有记录，配了 GPIO 唤醒也不会被拦下；经典 ESP32（QEMU）照原样调用 IDF，不记录、不快进。
- **给 Espressif 的需求**：C3 的浅睡 GPIO / UART 唤醒；S3/C5/C6/H2/P4 的浅睡（RTC_CNTL / PMU 睡眠状态机，定时唤醒后 CPU 接着执行）。每补上一块就把对应芯片 / 唤醒源加进 `ESPEMU_NATIVE_LIGHT_WAKE`（`src/sim/esp/sleep.mjs`）。

## 19. 设备机器可读描述：`iterb.device-description/1`

`simDevices()` 与 `iterb sim-devices --json` 的 `data` 返回同一纯 JSON 数组，可离线生成宿主事实表。数组顺序跟设备注册表一致；以 `type` 识别条目，不按数组下标绑定。运行时特性为 `simulation.device-description.v1`。原有字段保持兼容；同一主版本允许新增设备、参数、属性及可选字段，改变字段含义或形状需升目录版本。

| 字段 | 内容 |
| --- | --- |
| `schema`、`type` | `iterb.device-description/1` 与设备类型 |
| `chips` | 逐条对照过数据手册、由本模型覆盖的芯片型号（如 `st7789` 为 `["ST7789V", "ST7789V3"]`，`ssd1315` 为 `["SSD1315"]`）；宿主按型号映射设备类型时以它为准，不按名字相似推断。空数组表示该类型没有声明型号列表。内置描述文件设备的 `chips` 来自描述文件的 `chips` 字段（每份内置描述文件都写了：基本型号与数据手册订货表里的订货型号，如 `TMP102`、`TMP102AIDRLR`；Microchip 带 `-E/xx` 温度与封装后缀的订货号不列，只列基本型号或地址选项型号；同时有 I2C 与 SPI 的芯片在 `<type>` 与 `<type>-spi` 两条里都出现，按接法选） |
| `chipsBy?` | `{param, values: {取值: [型号]}}`：一个设备按参数覆盖多组型号时（`h-bridge`、`bldc-3pwm`、`bldc-hall-driver`、`digital-sensor`、`audio-amp`、`i2s-amp`、`rs485`、`rs232` 的 `chip`，`stepper-driver` 的 `chip`，`serial-hmi` 的 `model`，`at-modem`、`uart-bridge`、`uart-event`、`fingerprint`、`mhz19`、`winsen-gas`、`ld2410`、`ld2450` 的 `model`，`tcs34725` 的 `part`；内置描述文件设备 `sht4x`、`mcp4725` 按 `address` 分，见下），这个参数的每个取值覆盖哪些型号（没有核对过文档的取值为空数组，如 `uart-bridge` 的 `transparent`）；`chips` 是它们的并集。宿主按 `identity.chip` 选定设备类型的同时选定这个参数；同一型号对应多个取值时（`h-bridge` 的 L298P、`uart-event` 的 US516P6 即 SU-03T 与 VC-02）按模块区分。订货型号决定 I2C 地址的内置描述文件设备（`sht4x`：Datasheet SHT4x v7.3 表 11/12，`-AD1x`/`-ADCB` 0x44、`-BD1x`/`-BDCB` 0x45、`-CD1B` 0x46；`mcp4725`：地址选项 `MCP4725A0`..`A3` 各占 0x60/0x61 … 0x66/0x67）用 `{param: 'address', values: {'0x44': [型号], …}}`：键是两位小写十六进制的允许地址，每个允许地址一个键，只写基本型号的（`SHT40`、`MCP4725`）列在它有供货的每个地址下（`SHT41`、`SHT45` 只有 0x44，`SHT43` 0x44/0x45）；宿主选定型号即选定可用地址子集 |
| `needs`、`buses` | 必需的引擎端口能力；其中由引擎提供的总线列于 `buses`（`i2c`、`spi`、`i2s`、`uart`）。自行用引脚实现时序的模型按 `needs` 接线 |
| `pins`、`optionalPins`、`variants?` | 必接、可选及按配置变化的接线 |
| `params` | 建电路时的初始配置、默认值和说明；字段在这里出现不代表运行中可改。若有 `rangeBy`，量程随配置变化 |
| `actions`、`setParams` | 设备动作名；`set` 的完整参数说明见下方 |
| `actionArgs?` | 非 `set` 动作的可选参数目录，按动作名取 JSON Schema 对象。适用于 `i2s-mic.samples` 的有符号 16 位 PCM 数组，以及 `max30102.push` / `max30105.push` 的 18 位原始光学样本数组。参数目录从运行前校验用的同一份规格生成，未公开结构的动作仍可通过 `actions` 查到名字。 |
| `events?` | 已声明可作事件断言的 `{kind, description, requiresControlledClock?}[]`。按实例 id 与 `kind` 过滤 §9 的 `onDeviceEvent`，取事件的 `us` 计算间隔。`requiresControlledClock: true` 要求 `clock.controlled` 才能据此验收时序。模型事件是否产生以固件的接线、访问和供电为准。 |
| `setParamsFrom?` | 内联设备的参数来自此配置字段。目前为 `i2c-sensor` 的 `'descriptor'`；静态目录不猜它的量。传入 `simDevices({descriptor})` 得到相同规则编译的参数和状态 |
| `levelCeiling` | 模型的证据等级上限，`device`、`library` 或 `interface`。本次实际等级还取决于设备到达路径与引擎能力（见 §5）；旧字段 `level` 只在设备声明了上限时保留 |
| `timing` | 引擎名 → `controlled` 或 `wall`，与 `simCapabilities().clock` 和仿真结果的 `clock` 同源。目录列出时钟模式，不保证任一引擎能承载该设备；本次判断依据实际运行的时钟 |
| `observations` | `{path, type, unit, nullable?, requiresControlledClock?, published?, description?, absent?}[]`。带 `absent` 的路径是按键取值的表（`wifi-ap` 的 `mqtt.topics`、`mqtt.retained`）：表里没有的键，断言与探针读作 `absent` 的值，再往下读碰到 `null` 读作 `null`；宿主自己读状态时按同一规则读。路径相对原始设备 `state`（不包含宿主画面投影或 MCU 文字）。类型为 `number`、`boolean`、`string`、`object`、`array` 或 `mixed`；`mixed` 表示描述表达式不保证单一类型。某些状态未产生时为 `null`，或者只在相应配置下存在；`nullable: true` 显式声明该路径有 `null` 状态，例如没有有效测距结果时的 `rangeMm`。标为 `requiresControlledClock: true` 的量不能在墙钟引擎上证明精确时序。带 `published: <kind>` 的路径是设备发布事件（`kind` 即事件名）逐次带上的字段，事件数据正好是这些路径的当前值，宿主画布逐事件跟得上，可直接公布为可断言的输出；这类路径同时带 `description`（英文说明，宿主据此展示，不必手抄词表）。每台设备至多一种这样的事件，与上一次相同的事件不重发。目前这样声明的有：`mfrc522`、`pn532` 的 `rfid`（`antenna`、`cardState`、`selects`、`halts`），`tcs3200` 的 `output`（`photodiode`、`scalingPct`、`enabled`、`hz`），`scd30` 的 `status`（`continuous`、`intervalS`、`asc`、`altitudeM`、`pressureMbar`、`temperatureOffset`、`dataReady`、`reads`），`mhz19` 的 `status`（`range`、`abc`、`preheated`、`reads`、`zeroCalibrations`、`spanCalibrations`），`pms5003`/`pms7003` 的 `status`（`mode`、`asleep`、`frames`、`reads`），`ld2410` 的 `presence`（`presence`、`targetState`、上报的 `reportedMovingCm`/`reportedMovingEnergy`/`reportedStationaryCm`/`reportedStationaryEnergy`/`detectionCm`、`engineering`、`maxMovingGate`、`maxStaticGate`、`noOneS`、`baud`），`dfplayer-mini` 的 `player`（`status`、`track`、`volume`、`finished`），`audio-amp` 的 `amp`（`on`、`shutdown`、`muted`），`ad9833` 的 `output`（`waveform`、`status`、`outputHz`、`phaseDeg`） |

`setParams` 每条都含 `name`、`type`、`description` 及 `unit`（无单位为 `null`）。`type` 为 `number | boolean | enum | datetime | string`。数字带含端点的 `min/max`，可声明 `integer: true`；枚举以 `values` 给出允许的字符串；有格式要求的字符串带 `pattern`（完整锚定的 ECMAScript 正则源码，无标志），iterb 用同一份规则校验，宿主可据此在运行前校验（目前只有 `mfrc522.uid`：4/7/10 字节十六进制，首字节不能是 0x88）。允许字面量 `null` 的量用 `nullable: true` 标记，例如 VL6180X 无目标。只有确有固定初始值才提供 `default`；`set` 时省略字段不会填入默认值。

- `required: true` 是动作每次必填（I2C 寄存器写入的 `register`、`value` 要同时给），`requires: string[]` 则是只有写本字段时才要带的同动作参数（如校时的 `hour12` 伴随 `time`）。`maxBy: {param, values}` 按设备配置值查实际最大值；`maxFrom: {param, offset}` 用数值配置加偏移，例如 DS18B20 的 `sensor` 最大为 `count - 1`。这些限制与 `min/max` 同时生效。
- `rangeBy: {param, values}` 按设备配置值查 `{min, max}`，建电路与运行中注入共用。DHT11 使用旧版无符号整数帧（0–50 °C，20–90 %RH），DHT22 保留自身量程。
- `datetime` 用 ISO 8601 字符串。`format: 'local'` 是设备日历，无 `Z`、偏移或主机时区换算：`YYYY-MM-DDTHH:MM[:SS]`，亦接受空格分隔；`trim: true` 时先去掉首尾空白。按 `minYear/maxYear` 及真实日历校验；`leapYear: 'divisible-by-four'` 是 RTC 的 BCD 计数规则（DS3231 模型也接受 2100-02-29）。`format: 'utc'` 是带 `Z` 的 `YYYY-MM-DDTHH:MM:SS[.fraction]Z`，按公历校验。
- `settleMs` 是有设备模型依据的响应或采样时长，适用条件写在 `settleDescription`；不等于固件刷新界面所需时长。未声明说明模型没有固定响应界限。时钟的 `clockTickMs` 是模型走时步长。若有 `signalPeriodMs: {numerator, divisor}`，波形周期以该分子除以指定输入值计算，分母为零时无周期。
- 定时刺激和运行中注入都接受 `{device, action: 'set', <name>: value, …}`（定时可加 `at`），同用目录的规格进行校验。普通数字和布尔不接受字符串；仅在数字规格声明 `encoding: 'hex'` 时另收完整十六进制字面量，去掉外侧空白后可带 `0x` 或 `0X` 前缀，如 `"75"`、`"0x75"`。先按十六进制解析成整数再校验范围。未知参数、类型或范围错误、缺少动作必填/依赖参数在调度前报 `SIM_CIRCUIT_INVALID`。设备在实际观测时是否工作，以固件、供电、配置与引擎的运行结果为准。
- 单条刺激只能选 `action`、`power` 或 `console` 之一。控制台没有设备目标；供电可带 `device` 只切换单个设备，也可省略操作整机。混合操作及控制台/供电附带未知字段均报 `SIM_CIRCUIT_INVALID`。
- 内联描述的顶层 `state` 键不能包含点号；断言与探针用点号分隔嵌套路径，应使用对象值表达嵌套状态。

MCU 引脚状态不属于某种设备；以零参数 Node API `simPinObservations()` 读取，数组的元素形状和 `observations` 相同，路径相对 `pin` 断言与探针所读的状态（§6）。`level` 浮空时为 `null`，未确认周期时 `dutyPct` 为 `null`，未结束对应电平区间时 `lastHighMs/lastLowMs` 为 `null`。高低电平累计和最近时长均标记 `requiresControlledClock: true`；`timing` 报告本次时钟模式。该目录不改变 `simDevices()` 或 `iterb sim-devices` 的返回形状。

### 19.1 绕开替身的驱动：`simDriverBypasses()`

ESP32 族接电路时外设经 Arduino HAL 替身接到设备模型；固件里有驱动自己写外设或 GPIO 寄存器时，依赖它的设备收不到数据。链接审计按 ELF 符号判定（`src/sim/esp/link-audit.mjs` 的 `RULES`，每条有真实固件的链接证据），零参数 Node API `simDriverBypasses()` 把其中绕开替身的条目（不含让固件跑不下去的 stall）作为纯数据公布：`[{driver, library, chips, victim, why, fix}]`。`driver` 与仿真结果 `unsupported[].reason`、`SIM_DEVICE_UNSUPPORTED` 的 `details.driver` 相同；`victim` 是 `{needs}`（依赖该能力的设备）或 `{type}`；`library` 是这条绕路就是该 Arduino 库自身总线代码时的库索引名（如 `LovyanGFX`、`GFX Library for Arduino`、`TFT_eSPI`），IDF API 或只在部分芯片上选到绕路后端的库为 `null`。一个库可以有多条（不同的总线类）。判据是链接进来的符号，宿主据此只能说“用这个库的这些总线类时会被拒绝”，库里另有经 Arduino HAL 的路径时以审计结果为准。
