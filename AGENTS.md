# iter-builder

通用、轻量、开放的嵌入式编译 / 烧录 / 仿真工具链（Node.js `>=20.19.0`，纯 ESM `.mjs`，零构建步骤，`node:test`；可选依赖 `avr8js`、`rp2040js`）。

## 目录与依赖方向

- `bin/iterb.mjs` — CLI 入口（Node 版本门禁、代理重启）
- `src/` — 引擎与 API：`core ← store ← arduino ← native ← build ← device / sim ← api ← cli / index`
- `test/` — `node:test` 离线回归与 `test/e2e/`、`test/sim/` 联网固件测试
- `scripts/` — 本机验收工具（`verify-boards`、`verify-gate`、`bench-esp`、`descriptor-pipeline`）
- `docs/` — [HOST_CONTRACT.md](docs/HOST_CONTRACT.md)、[CLEANROOM.md](docs/CLEANROOM.md)、[README.zh-CN.md](docs/README.zh-CN.md)

## 常用命令

- `npm test` — 离线单元与回归测试（含 `test/agent-invariants.test.mjs`、`test/runtime-info.test.mjs`）
- `npm run verify:gate` — 芯片家族合并门槛（AVR / ESP32-S3 / ESP32-C3 / ESP32 真实固件仿真；改仿真、替身、构建配方后合入 `dev` 前必跑）
- `npm run test:e2e` / `npm run test:e2e:data` / `npm run test:sim` — 联网端到端与固件外设回归
- `npm run verify:boards` / `npm run bench:esp -- --base <ref|path> --new <ref|path>` — 全量编译与 ESP 仿真测速
- `npm pack --dry-run` — 核对 npm 发布载荷

## 净室与宿主边界

- **Cleanroom（Apache-2.0）**：严禁从 GPL/LGPL 或专有项目复制、翻译或逐结构移植代码。与 `arduino-cli`、`esptool` 的逐字节一致通过规范语义实现，禁止产物后处理；改动底层实现须遵守 [CONTRIBUTING.md](CONTRIBUTING.md)、[docs/CLEANROOM.md](docs/CLEANROOM.md) 与 [src/native/PROVENANCE.md](src/native/PROVENANCE.md)。
- **失败与等待**：外部工具失败一律经 [src/core/tool-output.mjs](src/core/tool-output.mjs) 表述（首条报错进消息，完整输出进 `details` 与 `<ITERB_HOME>/logs`），不得只留尾巴；退出码不可信的烧录工具（esp8266 upload.py、adafruit-nrfutil）只在 [src/device/upload-verdict.mjs](src/device/upload-verdict.mjs) 判定；编译与等锁不设时限，靠 `signal` 停。
- **Host Contract（API v1）**：公共库入口为 `src/index.mjs`，稳定契约见 [docs/HOST_CONTRACT.md](docs/HOST_CONTRACT.md)。`iterb` 不注册 `SIGINT`、不自行读写终端、不做产品通过判定；取消靠 `AbortSignal`，失败抛带 `code` / `fix` 的 `IterError`，`--json` 时 stdout 仅输出单个 JSON 信封。
- **Identity & Windows Home**：`runtimeInfo()` 计算 `package-runtime/v1` 摘要（排除 `.git`、`node_modules`、`AGENTS.md`、`CLAUDE.md`）；Windows 非 ASCII `ITERB_HOME` 由 `createContext` 自动映射共享 ASCII alias。

## 仿真设备注册表（按需懒加载）

- 全部仿真设备定义统一在 [src/sim/devices/index.mjs](src/sim/devices/index.mjs) 注册：`DEVICE_TYPES` 为 `LazyDeviceMap`（按电路 `type` 按需加载），`DEVICE_ORDER` 固定全量枚举顺序，`describeDevices()` 输出机器可读目录。
- 增删设备类型时须同步更新模块表与 `DEVICE_ORDER`，由 `test/agent-invariants.test.mjs` 守卫零漂移。

## 分支约定

- `origin`：`https://github.com/iterxlab/iter-builder.git`（`main` 稳定发布，`dev` 日常开发）。
