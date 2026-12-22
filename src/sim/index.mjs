/**
 * [INPUT]: 依赖 node:util 的 inspect，./esp/random 的 DEFAULT_SEED/SEEDED_ENTRIES，core/abort 的 withSignal，build/index 的 build/buildIdentity（采用设备构建时核对构建身份），build/progress 的 buildProgress，arduino/sketch 的 loadSketch/sketchSourcesDigest，arduino/context 的 resolveBoard/ensureReferencedTools（读平台随库 sdkconfig），devices/index 的 DEVICE_TYPES（simCapabilities），arduino/platform 的 FQBN 工具，core/fsx 的 sha256File，store/gc 的 useBuildDir（运行期间占用用到的构建目录，不被容量淘汰），./engines/*（avr、espemu、qemu、rp2040、renode）、./simtime 的 simClock、./world/*（电路合同、设备世界、断言）、./esp/link-audit、device/monitor 的 parseDuration。
 * [OUTPUT]: 对外提供 simulateCmake(ctx, {sketch, chip?, buildType?, defines?, toolchainFile?, ...同 simulate})、
 *           simulate(ctx, {sketch, fqbn, duration, platformVersion, buildDir, libraries, lockedLibraries, lockedLibraryArchives, properties, signal, onSerial, until, expect, gdb, cpu, circuit, onDeviceEvent, control, realtime, unsupported, eeprom, data, seed, mediaRoots, clockProfile?, wifiProbe?})
 *           → {engine, fqbn, simulatedMs, serial, pins, notes, stoppedBy, stoppedAtUs?, clock, firmware, random, fault?, expectations?, gdb?, cpu?, devices?, checks?, probes?, unsupported?, text?, boot?, warnings?, eeprom?, data?, radio?}；circuit.stopOnFailure 时确定失败按检查点返回 check-failed 与实际固件微秒时刻；wifiProbe 命中 STA 凭据对齐 / 稳定窗口时返回 stoppedBy 'wifi-probe'。
 *           mediaRoots：允许场景文件参数（vc0706 frame 的 file）读取的目录（绝对路径，world/media 按真实路径判定），不给即一律拒绝；不合法在构建前报 USAGE。
 *           seed：运行种子（非负安全整数，不给为固定默认值 DEFAULT_SEED，不合法报 USAGE）。random（总有）：ESP32 族接电路时 {level: 'library', via: 'hal-shim', seed}——固件的硬件随机数
 *           （esp_random / esp_fill_random）由替身换成只由种子决定的序列，每次启动的种子按启动序号派生（esp/random.mjs）；不带替身的运行与其余引擎 {level: 'unverifiable', seed: null, reason}。
 *           boot（给了电路就有）：{level: 'library', via: 'hal-shim', setup, setupAt, starts, setupEntries, restarts, panics}（ESP 族替身在 setup() 入口报到；restarts / panics 见 esp/boot.mjs 与 HOST_CONTRACT §18）| {level: 'unverifiable', setup: null, reason}；
 *           最后一次启动后没进 setup() 时 warnings 另有一条 driver 'boot'，有意外重启时另有一条 driver 'restart'；电路里同一 I2C 地址同时有多个器件应答时另有 driver 'i2c-collision'（world.warnings，所有引擎）。
 *           fault（esp-emu 模拟器停机时才有）：{at, reason, pc, backtrace: [{pc, function, file, line}], report}，同时 stoppedBy 'fault'（engines/espemu.mjs 的 parseFaultReport，HOST_CONTRACT §18.3）；固件自己的 panic 不停机，记在 boot.panics。
 *           sleep（esp-emu 接电路时，sleepResult）：{level, via, deepSleeps, lightSleeps, sleptUs, awakeUs}——每次深睡 / 浅睡的起止虚拟时刻、唤醒源与是否快进，不能如实仿真的浅睡带 unsupported（esp/sleep.mjs）。
 *           provisioned 的 wifi-ap：composeFlash 把它的凭据按 Wi-Fi 驱动的存储形状叠进 nvs 分区（esp/provision.mjs），合并镜像与 data 同一条路径。
 *           radio（ESP32 族）：{linked: [{use, symbols}], wifi: {observable, credentials, station, softAp, virtualAps} | {observable: false, reason, virtualAps?}}，见 radioResult 与 HOST_CONTRACT §16。
 *           data：同 build 的 data；esp-emu / QEMU（经典 ESP32）把镜像叠进整片 Flash（data/flash.bin，firmware.image 指向它），其余引擎 SIM_DATA_UNSUPPORTED。
 *           clock：{controlled, reason?}（周期 / 虚拟时钟的引擎可控，QEMU 墙钟不可控）；firmware：本次实际运行的 elf / 镜像路径与 sha256。
 *           simCapabilities(ctx, {fqbn, platformVersion?, signal?}) → {schema:'iterb.sim-capabilities/1', fqbn, mcu, engine, reason?, clock, circuit, capabilities, deviceTypes, eeprom, lifecycle, random}（只解析板卡，不编译不运行；random 声明种子是否生效、序列与时序各自是否可复现；
 *           lifecycle.deepSleep / lightSleep / firmwareRestart 声明深睡能否快进、哪些唤醒源按事实判定、固件重启与 panic 是否报出；
 *           lifecycle.storage.flash.preservedOnPowerCycle 与 powerCycle.preservesStorage 对接电路的 esp-emu 与 QEMU 为 true：同一次运行里已提交的 Flash 写入跨整机断电保留）。
 *           prepareSimulation(ctx, {sketch, fqbn, wired, deviceBuild?, ...同 build}) → 仿真产物（纯 JSON）；simulate 带 artifact 时只运行不构建，运行前由 reuseArtifact 核对源码与产物指纹，不符报 SIM_ARTIFACT_STALE。
 *           deviceBuild（build() 的结果）：仿真构建请求与它的构建身份（build/index 的 iterb-build-identity/1）逐项相同、产物文件未被改写时直接采用它，不再编译（产物 deviceBuild.adopted = true）；
 *           任何一项不同就照常构建，产物如实记 deviceBuild {adopted: false, differs}。
 *           simulationBuildPlan(ctx, {fqbn, wired, platformVersion?}) → {fqbn（仿真 FQBN）, wired, sameAsDevice}：不构建；sameAsDevice = 仿真构建请求与同参数的设备构建请求相同
 *           （FQBN 不变且没有替身源文件/属性：AVR、RP2040 不接电路、其余架构不接电路且 FQBN 不变），宿主据此决定先等设备构建再采用。
 *           另导出纯数据与纯函数供离线回归：CLOCKS、firmwareOf、overlayFlash、planCircuit、worldBinder、circuitResult、bootResult（AVR 另带 boot.startup：熔丝换算的上电复位时间与 bootloader 未执行的事实）、avrBootloaderFact、sleepResult、randomResult、seedOf、radioResult、verdict、liveControl、acceptEarlyStimuli、mergeProperties、simMenuChoices、idfBootHz、reuseArtifact、resolveClockProfile、wifiProbeOf（不进包入口 index.mjs）。
 * [POS]: sim 的入口；先构建（ESP32 自动切仿真变体：DIO Flash、P4 v3 芯片版本、Serial 走 UART、QEMU 上 CPU 频率取 IDF 启动频率以免运行中换频丢节拍），再按 build.mcu / build.chip / 板卡档案选引擎：
 *        AVR → avr8js，ESP32 / ESP32-C3/C5/C6/H2/P4/S3 → Espressif esp-emu（WASM；经典 ESP32 仅 --gdb 时回退 QEMU），
 *        ESP8266 / ESP8285 → esp8266-wasm（受控虚拟时钟 WASM 内核 + MMIO 替身），
 *        RP2040 → rp2040js + 官方 bootrom，
 *        ARM（STM32F1 / STM32F4 / SAMD21 / UNO R4 WiFi / Due / Wio Terminal）→ Renode；其余（含 ESP32-S2）诚实返回 SIM_UNSUPPORTED，编译与烧录不受影响。
 *        串口时间线：给了电路且接上时结果带 serialTimeline {segments: [{us, text}], truncated}，按行切段、带首字符的固件时刻，拼接即 serial（字段含义不变）。
 *        会话层统一：--until 提前结束、--expect 断言（CI）、--gdb 远程调试（QEMU / Renode / rp2040js）、--circuit 外设世界（可接 McuPort 的引擎，ESP 家族在上电前做链接审计）、外部 signal 体面收尾；串口经 onSerial 实时交给调用方。
 *        unsupported='report'（宿主用）：接不了的设备不让整次失败，列入 unsupported[]（code 见 docs/HOST_CONTRACT.md），指向它们的断言 ok:null；固件级阻断照旧抛错。
 *        进度：内部构建带 variant 'sim'（与并行的设备构建区分）；运行中引擎经 simClock 约每秒发 simtime（clock 取 CLOCKS：可控 = 'virtual'，QEMU = 'wall'）；
 *        无电路的 Renode 板（SAMD21 / UNO R4 / Due / Wio）是一次 RunFor 子进程，中途读不到仿真时刻，不发 simtime。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { inspect } from 'node:util';
import { throwIfAborted, withSignal } from '../core/abort.mjs';
import { CLOCKS } from './clocks.mjs';
import { fail, EXIT } from '../core/errors.mjs';
import { exists, sha256File, writeFileAtomic } from '../core/fsx.mjs';
import { ensureReferencedTools, resolveBoard } from '../arduino/context.mjs';
import { formatFqbn, parseFqbn } from '../arduino/platform.mjs';
import { readBoardPins } from '../arduino/variant-pins.mjs';
import { menuOptions, splitQuoted } from '../arduino/properties.mjs';
import { BUILD_IDENTITY_SCHEMA, build, buildIdentity } from '../build/index.mjs';
import { buildProgress } from '../build/progress.mjs';
import { loadSketch, sketchSourcesDigest } from '../arduino/sketch.mjs';
import { ensureTool } from '../store/install.mjs';
import { useBuildDir } from '../store/gc.mjs';
import { parseDuration } from '../device/monitor.mjs';
import { simClock } from './simtime.mjs';
import { seriesOf } from './engines/renode/stm32.mjs';
import { auditFirmware, classicBluetoothWarning, linkedRadios } from './esp/link-audit.mjs';
import { provisionedStation, seedNvs } from './esp/provision.mjs';
import { espCaps } from './esp/port.mjs';
import { attachWifiProbe, credentialMatchesAp } from './esp/radio.mjs';
import { deepSleepCaps, lightSleepCaps } from './esp/sleep.mjs';
import { DEFAULT_SEED, SEEDED_ENTRIES } from './esp/random.mjs';
import { espSimVariant } from './esp/variant.mjs';
import { esp8266Caps } from './esp8266/port.mjs';
import { esp8266SimVariant } from './esp8266/variant.mjs';
import { rp2040SimVariant } from './rp2040/variant.mjs';
import { unprobed, unverifiable } from './world/checks.mjs';
import { mediaRootsOf } from './world/media.mjs';
import { serialTimeline } from './world/serial-timeline.mjs';

const localRequire = createRequire(import.meta.url);
const lazyMod = (spec) => { let p; return () => (p ??= import(spec)); };
const loadDevicesMod = lazyMod('./devices/index.mjs');
const loadCircuitMod = lazyMod('./world/circuit.mjs');
const loadAvrMod = lazyMod('./engines/avr.mjs');
const loadEspEmuMod = lazyMod('./engines/espemu.mjs');
const loadEsp8266Mod = lazyMod('./engines/esp8266.mjs');
const loadQemuMod = lazyMod('./engines/qemu.mjs');
const loadRenodeMod = lazyMod('./engines/renode.mjs');
const loadRenodeSessionMod = lazyMod('./engines/renode/session.mjs');
const loadRp2040Mod = lazyMod('./engines/rp2040.mjs');
const loadCmakeMod = lazyMod('../build/cmake/index.mjs');

/* 引擎路由表（仅芯片名集合，免提前加载 5 个仿真引擎与 avr8js/rp2040js；实际能力与运行参数仍唯一来自各引擎模块）。 */
const AVR_MCU_NAMES = new Set(['atmega328p', 'atmega328', 'atmega168', 'atmega2560', 'atmega1280', 'atmega32u4']);
const ESPEMU_CHIP_NAMES = new Set(['esp32', 'esp32c3', 'esp32c5', 'esp32c6', 'esp32h2', 'esp32p4', 'esp32s3']);
const FAST_CLOCK_80_CHIPS = new Set(['esp32', 'esp32s3', 'esp32c3']);
const CLOCK_PROFILES = ['fast-80', 'native'];
const DEFAULT_WIFI_PROBE_SETTLE_MS = 150;
const ESP8266_MCU_NAMES = new Set(['esp8266', 'esp8285']);
const QEMU_CHIP_NAMES = new Set(['esp32', 'esp32s3', 'esp32c3']);
const RP2040_CHIP_NAMES = new Set(['rp2040']);

/* 仿真专用变体：只覆盖用户没指定、且板卡确有的菜单（engines 限定只对哪些引擎生效）——
 *  FlashMode=dio（仅 QEMU：它只模拟 DIO 读 Flash；esp-emu 直接跑 QIO 镜像，应用输出与 DIO 逐行一致，只有二级引导不同，
 *  所以 esp-emu 保持设备构建的 Flash 模式，仿真构建与设备构建的 core 缓存键相同）、ChipVariant=postv3（esp-emu 内置 P4 v3 量产 ROM）、
 *  CDCOnBoot=Disabled（XIAO 等默认把 Serial 接到 USB，模拟器只回传 UART；按显示名选，因各板选项 id 不统一）、
 *  CPUFreq = IDF 启动频率（仅 QEMU，见下）。
 *
 * FIXME(Espressif QEMU esp-develop-9.2.2-20260417，第三方缺陷的临时缓解)：
 *  根因：QEMU 的 Xtensa CCOUNT = ccount_base + 现频率 × (now − time_base)，CPU 时钟变化时没有重定基点
 *  （cpu clk-in 无变更回调，esp32_clk_update 只 clock_update_hz），频率一变 CCOUNT 按新频率把全部历史重算、整段跳变；
 *  已按旧频率排好的 CCOMPARE 定时器与跳变后的 CCOUNT 对不上，FreeRTOS 节拍丢失，两核停在 waiti 直到 32 位 CCOUNT 回绕（240 MHz 下最长约 17.9 s）。
 *  触发：Arduino 的 app_main 在调度器启动后调用 setCpuFrequencyMhz(F_CPU)，板卡默认 240 MHz 而预编译 IDF 按 sdkconfig 160 MHz 启动。
 *  缓解：用户没指定 CPUFreq 时选 build.f_cpu 等于 sdkconfig 启动频率的选项，setCpuFrequencyMhz 成为空操作，运行中不再换频。
 *  正确修复在 QEMU：给 CPU 的 clk-in 加变更回调，换频前按旧频率结算 CCOUNT、重设 ccount_base/time_base 并重排 CCOMPARE 定时器；
 *  上游修好并升级 qemu-assets.json 后删除这一项。用户显式选了别的频率、或固件自己换频时仍会触发（运行时会给出提示）。 */
const SIM_OPTIONS = [
  { menu: 'FlashMode', engines: ['qemu'], pick: (o) => o.id === 'dio' },
  { menu: 'ChipVariant', pick: (o) => o.id === 'postv3' },
  { menu: 'CDCOnBoot', force: true, pick: (o) => /^disabled$/i.test(o.label) },
  { menu: 'CPUFreq', engines: ['qemu'], pick: (o, facts) => facts.bootHz !== null && parseInt(o.prop('build.f_cpu'), 10) === facts.bootHz },
];

/** 预编译 IDF 的启动 CPU 频率（Hz），来自平台随库的 sdkconfig；读不到为 null。 */
export const idfBootHz = (sdkconfig) => {
  const mhz = Number(/^CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ=(\d+)\s*$/m.exec(sdkconfig ?? '')?.[1]);
  return mhz ? mhz * 1e6 : null;
};

/** 纯函数：板卡菜单数据 + 用户已选 + 引擎 + sdkconfig → 仿真要补的菜单选项 {menu: id}（与板卡默认相同的不补；force 项如 CDCOnBoot 即使用户已选 Enabled 也会强制覆盖为 Disabled）。 */
export function simMenuChoices({ boards, board, chosen = {}, engine, sdkconfig }) {
  const menus = menuOptions(boards, board);
  const facts = { bootHz: idfBootHz(sdkconfig) };
  const extra = {};
  for (const { menu, engines, force, pick } of SIM_OPTIONS) {
    if ((!force && chosen[menu]) || (engines && !engines.includes(engine))) continue;
    const opts = menus.get(menu) ?? [];
    const opt = opts.find((o) => pick({ ...o, prop: (k) => boards.get(`${board}.menu.${menu}.${o.id}.${k}`) }, facts));
    if (!opt) continue;
    /* 选中的就是板卡默认（菜单第一项）且用户未显式传入其他值时不写进 FQBN：保持与设备构建相同的 core 缓存键 */
    if (chosen[menu]) {
      if (chosen[menu] !== opt.id) extra[menu] = opt.id;
    } else if (opt !== opts[0]) {
      extra[menu] = opt.id;
    }
  }
  return extra;
}

async function simTarget(ctx, fqbn, version, { gdb = false } = {}) {
  const id = parseFqbn(fqbn);
  if (id.arch !== 'esp32') return { fqbn, properties: [] };
  const board = await resolveBoard(ctx, fqbn, { version });
  const engine = engineFor(id.arch, board.props.resolve('build.mcu'), board.props.resolve('build.chip'), { gdb });
  await ensureReferencedTools(ctx, board, ['compiler.sdk.path']);
  const sdkconfig = await fs.readFile(path.join(board.props.resolve('compiler.sdk.path'), 'sdkconfig'), 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; }); // 平台不带 sdkconfig：没有启动频率可依，不猜
  const extra = simMenuChoices({ boards: board.boards, board: id.board, chosen: id.options, engine, sdkconfig });
  const bootHz = idfBootHz(sdkconfig); const fCpu = parseInt(board.props.resolve('build.f_cpu'), 10);
  if (engine === 'qemu' && id.options.CPUFreq && bootHz && fCpu !== bootHz) {
    ctx.log.info(`warning: CPUFreq=${id.options.CPUFreq} differs from the ${bootHz / 1e6} MHz the firmware boots at; Espressif QEMU loses FreeRTOS ticks when the CPU clock changes at run time (stalls of up to ~18 s)`);
  }
  const nextFqbn = Object.keys(extra).length ? formatFqbn({ ...id, options: { ...id.options, ...extra } }) : fqbn;
  /* 部分板卡定义（如 Arduino-ESP32 3.3.11 的 nologo_esp32c3_super_mini）所有 CDCOnBoot 选项均写 build.cdc_on_boot=1，
   * 菜单层没有 Disabled 可选；仿真必须让 Serial 走 UART0（否则控制台与行协议替身全部失联），以构建属性兜底强制归零 */
  const cdcAfterMenu = extra.CDCOnBoot
    ? (board.boards.get(`${id.board}.menu.CDCOnBoot.${extra.CDCOnBoot}.build.cdc_on_boot`) ?? '0')
    : board.props.resolve('build.cdc_on_boot');
  const properties = cdcAfterMenu === '1' ? ['build.cdc_on_boot=0'] : [];
  return { fqbn: nextFqbn, properties };
}

function engineFor(arch, mcu, chip, { gdb = false } = {}) {
  if (arch === 'avr' && AVR_MCU_NAMES.has(mcu)) return 'avr8js';
  if (arch === 'esp32' && gdb && mcu === 'esp32') return 'qemu';
  if (arch === 'esp32' && ESPEMU_CHIP_NAMES.has(mcu)) return 'esp-emu';
  if (arch === 'esp32' && QEMU_CHIP_NAMES.has(mcu)) return 'qemu';
  if (arch === 'esp8266' && ESP8266_MCU_NAMES.has(mcu)) return 'esp8266-wasm';
  if (arch === 'rp2040' && RP2040_CHIP_NAMES.has(chip)) return 'rp2040js';
  return null;
}

/* ------------------------------------------------------------------ *
 *  会话控制：--until 命中即停、外部 signal 体面结束（清理临时目录）、串口实时交给调用方；所有引擎共用一个 signal。
 *  库不碰宿主进程：Ctrl+C 与屏幕输出归调用方（CLI 把 Ctrl+C 变成 abort('interrupt')，把 onSerial 接到 stdout）
 * ------------------------------------------------------------------ */
const stopReason = (signal) => (typeof signal.reason === 'string' ? signal.reason : 'stopped');

function session(req) {
  const ac = new AbortController(); const until = req.until ? new RegExp(req.until) : null;
  let text = ''; let stoppedBy = 'duration'; let clock = null; let stamped = false; const timeline = serialTimeline();
  const stop = (why) => { if (!ac.signal.aborted) { stoppedBy = why; ac.abort(); } };
  if (req.signal?.aborted) stop(stopReason(req.signal));
  req.signal?.addEventListener('abort', () => stop(stopReason(req.signal)), { once: true });
  return {
    signal: ac.signal,
    stop,
    onSerial: (chunk) => {
      text += chunk;
      const us = clock?.();
      if (us !== undefined && us !== null) { stamped = true; timeline.push(chunk, us); }
      req.onSerial?.(chunk);
      if (until?.test(text)) stop('until');
    },
    /* 电路接上后才有固件时钟；没有时钟的运行（没给电路、整块电路接不上）不产生串口时间线 */
    clock: (fn) => { clock = fn; },
    timeline: () => (stamped ? { serialTimeline: timeline.report() } : {}),
    end: () => stoppedBy,
  };
}

/* --expect 串口断言 + 电路 expect 设备断言：任何一条不过都失败，失败带上结果，CI 直接可用。
 * ok:null 是“查不了”（设备不被支持、仿真没走到断言时刻），既没通过也没失败，在结果里以 level:'unverifiable' + code 如实呈现 */
const describeCheck = (c) => `${c.pin === undefined ? c.device : `pin ${c.pin}`}.${c.path}${c.mode ? ` ${c.mode} in [${c.from}, ${c.to}]${c.firstAt === undefined ? '' : ` (at ${c.firstAt} us)`}` : ''} = ${JSON.stringify(c.actual)}`;

export function verdict(result, expect = []) {
  const expectations = expect.map((pattern) => ({ pattern, ok: new RegExp(pattern).test(result.serial) }));
  const out = { ...result, ...(expect.length ? { expectations } : {}) };
  const failedSerial = expectations.filter((e) => !e.ok).map((e) => `serial /${e.pattern}/`);
  const failedDevice = (result.checks ?? []).filter((c) => c.ok === false).map(describeCheck);
  const failed = [...failedSerial, ...failedDevice];
  if (failed.length) {
    throw fail('SIM_EXPECTATION_FAILED', `not met: ${failed.join('; ')}`, {
      details: { ...out, serialTail: result.serial.slice(-2000) }, fix: 'check the firmware output above, or adjust --expect / the circuit expect list / --duration',
    });
  }
  return out;
}

/* --gdb：按编译器前缀（xtensa-esp32-elf- / riscv32-esp-elf- / arm-none-eabi-）挑同架构的 gdb，平台声明的 gdb 工具按需安装 */
async function gdbHint(ctx, board, elf, port) {
  const cc = path.basename(splitQuoted(board.props.resolve('recipe.c.o.pattern'))[0] ?? '');
  const prefix = cc.replace(/(gcc|g\+\+|clang)(\.exe)?$/, ''); const arch = prefix.split('-')[0];
  const deps = board.tools.filter((t) => /gdb/.test(t.name));
  const dep = deps.find((t) => t.name.startsWith(arch)) ?? (deps.length === 1 ? deps[0] : null);
  const dirs = dep ? [(dep.dir ? dep : await ensureTool(ctx, dep)).dir] : board.tools.map((t) => t.dir).filter(Boolean);
  const perDir = await Promise.all(dirs.map(async (d) => {
    const names = await fs.readdir(path.join(d, 'bin')).catch(() => []);
    return names.filter((n) => /-gdb(\.exe)?$/.test(n)).map((n) => path.join(d, 'bin', n));
  }));
  const found = perDir.flat();
  const exe = found.find((f) => path.basename(f).startsWith(prefix)) ?? found.find((f) => path.basename(f).startsWith(arch)) ?? null;
  return { port, elf, gdb: exe, command: `${exe ? `"${exe}"` : `${prefix}gdb`} "${elf}" -ex "target remote localhost:${port}"` };
}

const GDB_ENGINES = new Set(['qemu', 'renode', 'rp2040js']);

/* 运行中的仿真时刻报告：时钟可控的引擎是虚拟时间，QEMU 是墙钟；--gdb（无限时长）时 targetMs 为 null */
const simtimeFor = (ctx, engine, durationMs) => simClock(ctx.log, { targetMs: durationMs, clock: CLOCKS[engine].controlled ? 'virtual' : 'wall' });

async function runEngine(engine, c) {
  const { r, board, project, mcu, chip, renode, durationMs } = c;
  const file = (ext) => path.join(r.buildDir, `${project}.${ext}`);
  const io = { ctx: c.ctx, durationMs, onSerial: c.onSerial, signal: c.signal, gdb: c.gdb, attach: c.attach, realtime: c.realtime, aliases: c.aliases, simtime: simtimeFor(c.ctx, engine, durationMs) };
  if (c.eeprom !== undefined && engine !== 'avr8js') throw fail('SIM_EEPROM_UNSUPPORTED', `${engine} has no EEPROM model; eeprom presets run on AVR boards (avr8js)`, { exit: EXIT.ENV, details: { engine } });
  if (engine === 'avr8js') {
    const fCpu = parseInt(board.props.resolve('build.f_cpu'), 10) || 16_000_000;
    /* 熔丝决定上电后的复位时间（engines/avr/startup）；值来自板卡定义，与烧录 bootloader 时写进芯片的是同一组 */
    const fuse = (k) => board.props.resolve(`bootloader.${k}_fuses`) || null;
    const fuses = { low: fuse('low'), high: fuse('high'), extended: fuse('extended') };
    const { runAvr } = await loadAvrMod();
    const out = await runAvr({ ...io, hexFile: file('hex'), mcu, variant: board.props.get('build.variant'), fCpu, eeprom: c.eeprom, fuses });
    return { mcu, ...out, startup: { ...out.startup, bootloader: avrBootloaderFact(board.props.resolve('bootloader.file') || null) } };
  }
  if (engine === 'renode' && renode.series) return (await loadRenodeSessionMod()).runStm32({ ...io, series: renode.series, elf: file('elf') });
  if (engine === 'renode') {
    const { runRenode } = await loadRenodeMod();
    const out = await runRenode({ ...io, profile: renode, elf: file('elf') });
    return { mcu: renode.id, ...out, pins: [], notes: [`Renode ${renode.id}; serial from ${out.uarts.join(', ') || 'no UART'}`, ...(renode.note ? [renode.note] : [])] };
  }
  if (engine === 'rp2040js') return { mcu: chip, ...(await (await loadRp2040Mod()).runRp2040({ ...io, binFile: file('bin'), fCpu: parseInt(board.props.resolve('build.f_cpu'), 10) || undefined })), notes: ['UART0 and USB CDC are both captured; all GPIO traced'] };
  if (engine === 'esp8266-wasm') {
    const flashImage = file('bin');
    if (!(await exists(flashImage))) throw fail('SIM_IMAGE_MISSING', `${flashImage} not produced by this platform version`, { exit: EXIT.ENV });
    const { esp8266ProfileFor, runEsp8266, runEsp8266Port } = await loadEsp8266Mod();
    const prof = esp8266ProfileFor(board);
    const dataImage = r.data?.image ?? null;
    const dataOffset = r.data?.partition?.offset ?? r.data?.offset ?? prof.fsOffset;
    if (c.attach) {
      return {
        mcu,
        ...(await runEsp8266Port({ ...io, flashImage, dataImage, dataOffset, profile: prof.profile, flashSize: prof.flashSize, variant: prof.variant, seed: c.seed })),
        notes: ['ESP8266 WASM simulator + iterb firmware shim: controlled virtual clock; peripherals and Wi-Fi arrive through the MMIO bridge'],
      };
    }
    return {
      mcu,
      ...(await runEsp8266({ ...io, flashImage, dataImage, dataOffset, profile: prof.profile, flashSize: prof.flashSize, seed: c.seed })),
      notes: ['ESP8266 WASM simulator: controlled virtual clock; GPIO traced from output registers'],
    };
  }
  const flashImage = c.flashImage ?? file('merged.bin');
  if (!(await exists(flashImage))) throw fail('SIM_IMAGE_MISSING', `${flashImage} not produced by this platform version`, { exit: EXIT.ENV });
  if (engine === 'esp-emu' && c.attach) return { mcu, ...(await (await loadEspEmuMod()).runEspEmuPort({ ...io, chip: mcu, flashImage, elfFile: file('elf'), cpu: c.cpu, seed: c.seed, clockProfile: c.clockProfile })), notes: ['Espressif esp-emu + iterb firmware shim: peripherals arrive through the HAL shim'] };
  if (engine === 'esp-emu') return { mcu, ...(await (await loadEspEmuMod()).runEspEmu({ ...io, chip: mcu, flashImage, elfFile: file('elf'), cpu: c.cpu, clockProfile: c.clockProfile })), notes: ['Espressif esp-emu: simulated time from CPU cycles; GPIO traced from output registers'] };
  if (c.attach) return { mcu, ...(await (await loadQemuMod()).runClassicQemuPort({ ...io, chip: mcu, flashImage, seed: c.seed })), notes: ['Espressif QEMU + iterb firmware shim: wall-clock time'] };
  return { mcu, simulatedMs: durationMs, ...(await (await loadQemuMod()).runQemu({ ...io, chip: mcu, flashImage })), pins: [], notes: ['wall-clock duration; GPIO is not traced under QEMU'] };
}

/**
 * 构建属性合并：调用方的 key=value 在前；仿真变体要加的同名属性接在调用方的值后面（如 compiler.c.elf.extra_flags 的 --wrap 清单），
 * 两边都不丢：调用方的链接参数照常生效，替身的 --wrap 也仍在。
 */
export function mergeProperties(user, variant) {
  const keyOf = (kv) => kv.slice(0, kv.indexOf('=')).trim();
  const out = [...user];
  for (const kv of variant) {
    const at = out.findLastIndex((u) => u.includes('=') && keyOf(u) === keyOf(kv));
    if (at < 0) { out.push(kv); continue; }
    out[at] = `${out[at]} ${kv.slice(kv.indexOf('=') + 1)}`;
  }
  return out;
}

/* 只有接了 McuPort 的引擎才能承载外设世界；其余引擎诚实拒绝（'report' 下如实列出），不让设备被静默忽略 */
const PORT_ENGINES = new Set(['avr8js', 'rp2040js', 'esp-emu', 'esp8266-wasm', 'qemu']);

/* 时钟：周期 / 虚拟时钟的引擎由仿真自己推进，结果可复现；QEMU 跑在宿主墙钟上 */
export { CLOCKS };

/* 每个引擎实际装进模拟器的镜像（构建产物扩展名）；Renode 直接加载 ELF，没有单独的镜像 */
const IMAGES = { avr8js: 'hex', 'esp-emu': 'merged.bin', 'esp8266-wasm': 'bin', qemu: 'merged.bin', rp2040js: 'bin', renode: null };

const fingerprint = async (file) => ({ path: file, sha256: await sha256File(file) });

/* 构建产出的 ELF 总是给出指纹（符号与调试以它为准），再加上引擎实际装进模拟器的镜像 */
export async function firmwareOf({ engine, r, project, flashImage }) {
  const file = (ext) => path.join(r.buildDir, `${project}.${ext}`);
  const image = flashImage ?? (IMAGES[engine] ? file(IMAGES[engine]) : null);
  const elf = r.artifacts.some((a) => a.name.endsWith('.elf')) ? { elf: await fingerprint(file('elf')) } : {};
  return { fqbn: r.fqbn, ...elf, ...(image ? { image: await fingerprint(image) } : {}) };
}

/* ------------------------------------------------------------------ *
 *  data：引擎装的是整片 Flash 镜像（merged.bin，已按 flash 大小补齐）时，把文件系统镜像叠到数据分区偏移，
 *  固件里的 LittleFS.begin() 读到的就是 data/ 的内容；其余引擎没有可写的整片 Flash，诚实拒绝
 * ------------------------------------------------------------------ */
const FLASH_IMAGE_ENGINES = new Set(['esp-emu', 'qemu']);

export function overlayFlash(flash, image, offset) {
  const out = Buffer.alloc(Math.max(flash.length, offset + image.length), 0xff);
  flash.copy(out);
  image.copy(out, offset);
  return out;
}

/* 整片 Flash：合并镜像上叠数据分区（data）与已配网设备的 NVS（provisioned wifi-ap）；都没有时引擎直接用合并镜像。
 * NVS 只叠在装整片 Flash 的引擎上：其他引擎没有 wifi 能力，wifi-ap 本身就会被能力检查报出来 */
async function composeFlash(engine, r, project, station) {
  /* ESP8266 没有 ESP-IDF 分区表与 NVS 分区；数据镜像直接传给 runEsp8266* 按 spiffs_start 叠入 SPI0 Flash */
  if (engine === 'esp8266-wasm') return { flashImage: undefined, stored: null };
  if (r.data && !FLASH_IMAGE_ENGINES.has(engine)) {
    throw fail('SIM_DATA_UNSUPPORTED', `${engine} does not load a whole flash image, so a data filesystem cannot be placed in it`, {
      exit: EXIT.ENV, details: { engine, supported: [...FLASH_IMAGE_ENGINES] }, fix: 'data images simulate on esp-emu (ESP32-C3/C5/C6/H2/P4/S3) and QEMU (classic ESP32)',
    });
  }
  const nvs = station && FLASH_IMAGE_ENGINES.has(engine) ? seedNvs({ partitions: await fs.readFile(path.join(r.buildDir, `${project}.partitions.bin`)), seed: station }) : null;
  if (!r.data && !nvs) return { flashImage: undefined, stored: null };
  const merged = path.join(r.buildDir, `${project}.merged.bin`);
  if (!(await exists(merged))) throw fail('SIM_IMAGE_MISSING', `${merged} not produced by this platform version`, { exit: EXIT.ENV });
  let flash = await fs.readFile(merged);
  if (r.data) flash = overlayFlash(flash, await fs.readFile(r.data.image), r.data.partition.offset);
  if (nvs) flash = overlayFlash(flash, nvs.image, nvs.offset);
  const out = path.join(r.buildDir, r.data ? 'data' : 'nvs', 'flash.bin');
  await writeFileAtomic(out, flash);
  return { flashImage: out, stored: nvs ? { ...station, partition: { label: nvs.label, offset: nvs.offset } } : null };
}

const POLICIES = ['fail', 'report'];

function policyOf(value = 'fail') {
  if (!POLICIES.includes(value)) throw fail('USAGE', `unsupported must be ${POLICIES.join(' or ')}, got ${JSON.stringify(value)}`, { exit: EXIT.USAGE, fix: '--unsupported report' });
  return value;
}

/** 运行时时钟档位：esp-emu 上 esp32/esp32s3/esp32c3 默认 'fast-80'（除非 FQBN 显式指定 CPUFreq 或调用方显式指定 'native'）；其余一律 'native'。 */
export function resolveClockProfile({ engine, mcu, fqbn, clockProfile } = {}) {
  if (clockProfile !== undefined && !CLOCK_PROFILES.includes(clockProfile)) {
    throw fail('USAGE', `clockProfile must be ${CLOCK_PROFILES.join(' or ')}, got ${JSON.stringify(clockProfile)}`, { exit: EXIT.USAGE });
  }
  if (engine !== 'esp-emu' || !FAST_CLOCK_80_CHIPS.has(mcu)) return 'native';
  if (clockProfile) return clockProfile;
  const explicitCpuFreq = fqbn ? Boolean(parseFqbn(fqbn).options.CPUFreq) : false;
  return explicitCpuFreq ? 'native' : 'fast-80';
}

/** Wi-Fi 对齐探测提前结束选项校验与归一化。 */
export function wifiProbeOf(value) {
  if (value === undefined || value === false) return null;
  if (value === true) return { settleMs: DEFAULT_WIFI_PROBE_SETTLE_MS };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const settleMs = value.settleMs === undefined ? DEFAULT_WIFI_PROBE_SETTLE_MS : value.settleMs;
    if (typeof settleMs !== 'number' || !Number.isFinite(settleMs) || settleMs < 0) {
      throw fail('USAGE', `wifiProbe.settleMs must be a non-negative finite number, got ${inspect(settleMs)}`, { exit: EXIT.USAGE });
    }
    return { settleMs };
  }
  throw fail('USAGE', `wifiProbe must be a boolean or { settleMs?: number }, got ${inspect(value)}`, { exit: EXIT.USAGE });
}

/* 运行种子：决定固件拿到的硬件随机数（目前只有带替身的 ESP32 族，见 esp/random）。不给 = 固定默认值，所以可复现是默认行为；给了就必须是非负安全整数 */
export function seedOf(value) {
  if (value === undefined) return DEFAULT_SEED;
  if (Number.isSafeInteger(value) && value >= 0) return value;
  throw fail('USAGE', `seed must be a non-negative safe integer (0 to 2^53 - 1), got ${inspect(value)}`, { exit: EXIT.USAGE, fix: '--seed 42' });
}

/* 种子只经固件替身起作用：ESP32 与 ESP8266 接电路时替身才链进固件；其余引擎没有替身。没起作用时结果与能力声明都如实写明原因，不报一个没用上的种子 */
const SEEDED_ENGINES = new Set(['esp-emu', 'esp8266-wasm', 'qemu']);
const SEED_NEEDS_SHIM = 'the firmware ran without the shim that seeds its hardware random numbers; the shim is linked only when the simulation has a circuit';
const unseeded = (engine) => (engine === 'avr8js'
  ? "AVR has no hardware random number generator; random() is the C library generator and follows the firmware's own randomSeed()"
  : `${engine} does not seed the firmware's random numbers; a run seed only reaches the ESP32 / ESP8266 firmware shims (esp-emu, esp8266-wasm, QEMU)`);

/* 随机数事实：ESP32 族接电路时由替身给出（level library：esp_random / esp_fill_random 被接管，序列由 seed 决定）；
 * 不带替身的运行与其余引擎 seed: null + level 'unverifiable'，并说明原因 */
export function randomResult(world, engine) {
  if (world?.port.random) return { random: world.port.random.report() };
  return { random: { level: 'unverifiable', seed: null, reason: SEEDED_ENGINES.has(engine) ? SEED_NEEDS_SHIM : unseeded(engine) } };
}

/* 调用方明说了种子、这次运行却用不上：除了结果里的 random.reason，再给人读日志一行，不让它被静默忽略 */
function noteSeed(ctx, req, facts) {
  if (req.seed !== undefined && facts.random.seed === null) ctx.log.info(`note: seed ${req.seed} has no effect on this run: ${facts.random.reason}`);
  return facts;
}

/* 电路能不能接到这个引擎上：null = 能；否则是整块电路的缺口（code 进 unsupported[]，error 是 'fail' 策略下的错误） */
function circuitGap(engine, renode) {
  if (PORT_ENGINES.has(engine) || renode?.series) return null;
  const reason = `${engine} has no device port for this board yet; --circuit runs on ${[...PORT_ENGINES, 'renode (STM32F1, STM32F4)'].join(', ')}`;
  return { code: 'ENGINE_NO_DEVICE_PORT', reason, error: fail('SIM_DEVICE_UNSUPPORTED', reason, { exit: EXIT.ENV, details: { engine, supported: [...PORT_ENGINES] } }) };
}

/**
 * 电路计划 {declared, circuit, unsupported}：circuit 是真正接到引擎上的电路（接不上时为 null）；
 * 'report' 下整块电路接不上时固件照常无电路运行，全部设备进 unsupported。
 */
export function planCircuit({ engine, circuit, gdb, renode, policy }) {
  if (!circuit) return { declared: null, circuit: null, unsupported: [] };
  if (gdb) throw fail('SIM_GDB_UNSUPPORTED', '--gdb cannot be combined with --circuit', { exit: EXIT.USAGE });
  const gap = circuitGap(engine, renode);
  if (!gap) return { declared: circuit, circuit, unsupported: [] };
  if (policy === 'fail') throw gap.error;
  return { declared: circuit, circuit: null, code: gap.code, unsupported: circuit.devices.map((d) => ({ device: d.id, type: d.type, code: gap.code, reason: gap.reason })) };
}

const NO_AUDIT = { warnings: [], unsupported: [], reach: () => null, enforce() {} };

const noteUnsupported = (ctx, list) => { for (const u of list) ctx.log.info(`unsupported: ${u.reason} [${u.code}]`); };

/* 运行中注入：control.send 从 simulate 一开始就可用——编译、下载、引擎启动期间到达的刺激先校验再排队，世界建好时按序交给它，
 * 不会因为“还没启动”被静默丢掉；没有电路（或整块电路接不上）时注入无处可去，调用即同步失败 */
/* 调用 simulate 的同一拍里（任何 await 之前）就让 control.send 可用：电路还没读进来，先原样收下，
 * 读到电路后由 liveControl 统一校验；门面层（api.simulate）与本模块入口都先调用它 */
export function acceptEarlyStimuli(control) {
  if (control && !control.send) control.send = (raw) => { (control.early ??= []).push(raw); };
}

export function liveControl(control, circuit) {
  if (!control) return { attach() {}, close() {} };
  const pending = []; let world = null; let closed = circuit ? null : 'this simulation has no circuit';
  const early = control.early?.splice(0) ?? [];
  if (early.length && closed) throw fail('SIM_INPUT_UNSUPPORTED', `live stimulus rejected: ${closed}`, { exit: EXIT.USAGE, fix: 'pass a circuit; live stimuli act on its devices' });
  if (early.length) {
    const { normalizeStimulus } = localRequire('./world/circuit.mjs');
    for (const raw of early) { normalizeStimulus(raw, circuit.devices, circuit.media); pending.push(raw); }
  }
  control.send = (raw) => {
    if (closed) throw fail('SIM_INPUT_UNSUPPORTED', `live stimulus rejected: ${closed}`, { exit: EXIT.USAGE, fix: 'pass a circuit; live stimuli act on its devices' });
    if (world) return world.send(raw);
    localRequire('./world/circuit.mjs').normalizeStimulus(raw, circuit.devices, circuit.media);
    pending.push(raw);
  };
  return {
    attach(w) { world = w; for (const raw of pending.splice(0)) w.send(raw); },
    close(reason) { closed ??= reason; pending.length = 0; },
  };
}

/* 世界在引擎建好 McuPort 时才能创建：能力缺口先报，再执行链接审计的阻断，都发生在固件上电之前；同时把运行中注入接到 control */
export function worldBinder(ctx, circuit, req, audit, policy, live, onStop, wifiProbe = null) {
  const holder = { world: null };
  if (!circuit) live.close('no device of this circuit can run on this engine');
  holder.attach = !circuit ? undefined : (port) => {
    const timing = CLOCKS[port.engine].controlled ? 'controlled' : 'wall';
    const { createWorld } = localRequire('./world/world.mjs');
    holder.world = createWorld({ circuit, port, timing, onEvent: req.onDeviceEvent, onStop, unsupported: policy, dropped: audit.unsupported, reach: audit.reach, text: audit.text });
    audit.enforce(policy);
    noteUnsupported(ctx, holder.world.unsupported());
    if (wifiProbe && port.radio) attachWifiProbe({ port, circuit, settleMs: wifiProbe.settleMs });
    live.attach(holder.world);
    return holder.world;
  };
  return holder;
}

/* 电路结果：有世界时取最终状态、断言与探针；整块电路接不上（'report'）时没有世界，断言与探针全部查不了（设备与 MCU 引脚同一个原因） */
export function circuitResult(world, plan) {
  if (world) {
    world.finish();
    return { devices: world.report(), checks: world.checks(), probes: world.probes(), unsupported: world.unsupported(), text: world.text(), ...(world.port.stopped ? { stoppedAtUs: world.port.stopped.stoppedAtUs } : {}) };
  }
  if (!plan.declared) return {};
  return {
    devices: {}, checks: plan.declared.expect.map((e) => unverifiable(e, plan.code)), probes: plan.declared.probes.map((p) => unprobed(p, plan.code)), unsupported: plan.unsupported,
    text: { level: 'unverifiable', code: plan.code },
  };
}

/**
 * @param {{sketch, fqbn, duration?, platformVersion?, buildDir?, libraries?: string[], properties?: string[], signal?: AbortSignal, onSerial?: (chunk: string) => void, until?: string, expect?: string[], gdb?: number, cpu?: boolean, circuit?: string|object, onDeviceEvent?: (e) => void, control?: object, realtime?: boolean, unsupported?: 'fail'|'report', eeprom?: Array<{at?: number, data: number[]|string}>, data?: true|{dir?: string, filesystem?: string, partition?: string}, seed?: number, mediaRoots?: string[]}} req
 *   platformVersion：钉平台版本，透传给内部 build（缺省同 build：锁文件 → 已装最高 → 索引最新）；
 *   libraries / properties：额外库目录与 key=value 构建属性，同 build，透传给内部 build（ESP 接电路时替身的同名属性接在调用方的值后面）；
 *   signal：外部结束（abort 的字符串 reason 写进 stoppedBy，CLI 的 Ctrl+C 是 'interrupt'）；onSerial：串口输出实时回调；
 *   until：串口命中该正则即提前结束；expect：每条正则都须出现，否则 SIM_EXPECTATION_FAILED；
 *   gdb：在该端口开 GDB 远程调试并一直运行到 signal 结束（QEMU / Renode / rp2040js）；
 *   cpu：true 时结果带 cpu（各核最后的 PC 与所在函数、最近窗口的热点函数，见 esp/cpu-trace），只在 esp-emu 上，其余引擎报 SIM_CPU_UNSUPPORTED；
 *   circuit：电路文件路径或对象（iterb sim-devices 列出全部设备类型）；onDeviceEvent：设备事件流；
 *   control：运行中注入入口，调用 simulate 后 control.send(stimulus) 立即可用（世界建好前到达的刺激校验后排队，按序生效）；realtime：按墙钟配速；
 *   unsupported：'fail'（默认）引擎接不了的设备让整次失败；'report' 把它们列入结果 unsupported[]，相关断言 ok:null。
 *   eeprom：AVR EEPROM 初始内容 [{at?, data: 字节数组|hex}]（其余引擎报 SIM_EEPROM_UNSUPPORTED），结果的 eeprom 是结束时内容。
 *   data：true 或 {dir, filesystem, partition?}，文件系统镜像随固件进模拟 Flash（esp-emu、QEMU 经典 ESP32），结果带 data 段。
 *   seed：运行种子（非负安全整数；省略 = 固定默认值）。ESP32 族接电路时决定固件的硬件随机数序列，结果的 random 报告用的种子；用不上时 random.seed 为 null 并说明原因。
 */
/* ------------------------------------------------------------------ *
 *  仿真产物：构建与运行分开。prepareSimulation 构建一次（仿真 FQBN + 是否带替身），
 *  之后任意次 simulate({artifact}) 只运行不构建：场景、刺激、断言、时长都是运行参数，不进构建身份。
 *  产物带 sketch 源文件与镜像的指纹，运行前逐一核对，任何一项变了都报 SIM_ARTIFACT_STALE，不用旧固件冒充新源码。
 * ------------------------------------------------------------------ */
const ARTIFACT_SCHEMA = 'iterb-sim-artifact/1';
/* ESP 家族（ESP32 / ESP8266）与 RP2040（arduino-pico）接电路才带固件替身；不接电路的构建保持与设备构建相同的配方。调用方的额外库目录与构建属性原样透传，替身属性与之合并 */
const simVariant = (arch) => (arch === 'rp2040' ? rp2040SimVariant(arch) : arch === 'esp8266' ? esp8266SimVariant(arch) : espSimVariant(arch));

/* 仿真版的构建请求（与 build 同形）：设备构建请求 + 接电路时的替身源文件与属性 + 仿真覆盖属性（如 build.cdc_on_boot=0） */
function overrideProperties(list, overrides) {
  if (!overrides.length) return list;
  const keys = new Set(overrides.map((kv) => kv.slice(0, kv.indexOf('=')).trim()));
  return [...list.filter((kv) => !kv.includes('=') || !keys.has(kv.slice(0, kv.indexOf('=')).trim())), ...overrides];
}

function simBuildRequest(req, fqbn, wired, simProperties = []) {
  const variant = wired ? simVariant(parseFqbn(fqbn).arch) : {};
  const properties = overrideProperties(mergeProperties(req.properties ?? [], variant.properties ?? []), simProperties);
  return {
    sketch: req.sketch, fqbn, platformVersion: req.platformVersion, buildDir: req.buildDir, signal: req.signal, libraries: req.libraries, lockedLibraries: req.lockedLibraries, lockedLibraryArchives: req.lockedLibraryArchives,
    extraSources: variant.extraSources, onDemandSources: variant.onDemandSources, properties, data: req.data,
  };
}

function buildSim(ctx, req, fqbn, wired, simProperties = []) {
  return build(ctx, { ...simBuildRequest(req, fqbn, wired, simProperties), variant: 'sim' });
}

/**
 * 不构建：这块板的仿真构建是否就是设备构建（同一 FQBN、没有替身源文件与属性）。
 * @param {{fqbn: string, wired?: boolean, platformVersion?: string, signal?: AbortSignal}} req
 * @returns {Promise<{fqbn: string, wired: boolean, sameAsDevice: boolean}>}
 */
export async function simulationBuildPlan(ctx, req) {
  ctx = withSignal(ctx, req.signal);
  const { fqbn, properties: simProperties } = await simTarget(ctx, req.fqbn, req.platformVersion);
  const wired = Boolean(req.wired);
  const variant = wired ? simVariant(parseFqbn(fqbn).arch) : {};
  return { fqbn, wired, sameAsDevice: fqbn === req.fqbn && !simProperties.length && !variant.extraSources?.length && !variant.onDemandSources?.length && !variant.properties?.length };
}

/*
 * 采用设备构建：仿真构建请求此刻的构建身份（buildIdentity，不构建）与设备构建记下的身份逐项相同（sketch 内容与主文件名、配方、库候选与库锁；
 * 仿真请求带 data 时数据分区规格与内容也要相同），且设备构建的产物文件仍是它当时产出的字节（sha256），才采用。
 * sketch 所在位置不进身份：仿真 sketch 可以是同一份源码的另一个暂存目录，采用后运行的就是设备固件本身。
 * 返回 {artifact} 或 {differs: [...]}（哪几项不同），不猜、不放宽。
 */
async function adoptDeviceBuild(ctx, req, fqbn, wired, simProperties = []) {
  const device = req.deviceBuild;
  if (device?.identity?.schema !== BUILD_IDENTITY_SCHEMA) return { differs: ['identity'] };
  const request = simBuildRequest(req, fqbn, wired, simProperties);
  const want = await buildIdentity(ctx, request);
  const differs = Object.keys(want.parts).filter((k) => want.parts[k] !== device.identity.parts?.[k]);
  if (want.data !== null && want.data !== device.identity.data) differs.push('data');
  if (differs.length) return { differs };
  /* 仿真不要数据分区时只采用固件产物，镜像不进产物清单 */
  const image = device.data?.image;
  const files = device.artifacts.filter((a) => want.data !== null || a.path !== image);
  const checked = await Promise.all(files.map(async (a) => (
    Boolean(a.sha256) && (await exists(a.path)) && (await sha256File(a.path)) === a.sha256
  )));
  if (checked.some((ok) => !ok)) return { differs: ['artifacts'] };
  const sketch = await loadSketch(req.sketch);
  const progress = buildProgress(ctx.log, { variant: 'sim', sketch: sketch.name, fqbn });
  ctx.log.step(`simulation build of ${sketch.name}: reusing the device build (identical build identity ${want.firmware.slice(0, 12)})`);
  progress.phase('done', 'device build reused');
  return {
    artifact: {
      schema: ARTIFACT_SCHEMA, sketch: sketch.dir, requestedFqbn: req.fqbn, fqbn, wired, buildDir: device.buildDir,
      platform: { id: device.platform.id, version: device.platform.version }, artifacts: files.map((a) => ({ name: a.name, path: a.path, sha256: a.sha256 })),
      sources: await sketchSourcesDigest(sketch.dir, [device.buildDir]),
      ...(want.data !== null && device.data ? { data: device.data } : {}),
      deviceBuild: { adopted: true, identity: want.firmware },
    },
  };
}

/**
 * 只构建、不运行：得到之后可反复交给 simulate({artifact}) 的仿真产物。
 * @param {{sketch, fqbn, wired?: boolean, platformVersion?, buildDir?, libraries?, properties?, data?, signal?, deviceBuild?: object}} req
 *   wired：之后的运行是否接电路（ESP 家族接电路要带固件替身）；与之后 simulate 的 circuit 有无必须一致。
 *   deviceBuild：同一 sketch 的设备构建结果（build() 的返回值，可跨进程传递）；构建身份相同就采用它（adoptDeviceBuild），不再编译。
 * @returns {Promise<object>} 纯 JSON 的产物描述（可跨进程传递）：schema、sketch、仿真 FQBN、wired、构建目录、产物文件与指纹、sketch 源文件指纹。
 */
export async function prepareSimulation(ctx, req) {
  ctx = withSignal(ctx, req.signal);
  const { fqbn, properties: simProperties } = await simTarget(ctx, req.fqbn, req.platformVersion);
  const wired = Boolean(req.wired);
  const adoption = req.deviceBuild ? await adoptDeviceBuild(ctx, req, fqbn, wired, simProperties) : null;
  if (adoption?.artifact) return adoption.artifact;
  if (adoption) ctx.log.info(`simulation build: the device build is not reused (${adoption.differs.join(', ')} differ), building`);
  const r = await buildSim(ctx, req, fqbn, wired, simProperties);
  const sources = await sketchSourcesDigest(r.sketch, [r.buildDir]);
  const files = await Promise.all(r.artifacts.map(async (a) => ({ name: a.name, path: a.path, sha256: await sha256File(a.path) })));
  return {
    schema: ARTIFACT_SCHEMA, sketch: r.sketch, requestedFqbn: req.fqbn, fqbn, wired, buildDir: r.buildDir,
    platform: { id: r.platform.id, version: r.platform.version }, artifacts: files, sources,
    ...(r.data ? { data: r.data } : {}),
    ...(adoption ? { deviceBuild: { adopted: false, differs: adoption.differs } } : {}),
  };
}

async function canonicalSketchDir(p) {
  const abs = path.resolve(p);
  const st = await fs.stat(abs).catch(() => null);
  const dir = st && !st.isDirectory() ? path.dirname(abs) : abs;
  return fs.realpath(dir).catch(() => dir);
}

/* 运行前核对产物：结构、对象一致（同一 sketch、同一 FQBN、接线方式相符）、源码没变、产物文件没被改写；不一致就拒绝，不偷偷重建 */
export async function reuseArtifact(artifact, req, wired) {
  const stale = (why, details = {}) => fail('SIM_ARTIFACT_STALE', `simulation artifact cannot be reused: ${why}`, {
    exit: EXIT.USAGE, details, fix: 'call prepareSimulation again after changing the sketch, board or wiring, then pass the new artifact',
  });
  if (artifact?.schema !== ARTIFACT_SCHEMA) throw stale(`unknown artifact schema ${JSON.stringify(artifact?.schema)}`);
  if (typeof artifact.sketch !== 'string' || !artifact.sketch) throw stale('missing sketch path');
  if (req.sketch && (await canonicalSketchDir(req.sketch)) !== (await canonicalSketchDir(artifact.sketch))) throw stale('it was built from another sketch', { sketch: req.sketch, artifact: artifact.sketch });
  if (req.fqbn && req.fqbn !== artifact.requestedFqbn) throw stale('it was built for another board', { fqbn: req.fqbn, artifact: artifact.requestedFqbn });
  if (wired !== artifact.wired) throw stale(wired ? 'it was built without the device shim, but this run has a circuit' : 'it was built with the device shim, but this run has no circuit');
  const sources = await sketchSourcesDigest(artifact.sketch, [artifact.buildDir]);
  if (sources !== artifact.sources) throw stale('the sketch sources changed since it was built');
  const bad = await Promise.all(artifact.artifacts.map(async (f) => (
    (await exists(f.path)) && (await sha256File(f.path)) === f.sha256 ? null : f
  )));
  const firstBad = bad.find(Boolean);
  if (firstBad) throw stale(`${firstBad.name} changed or is missing since it was built`, { file: firstBad.path });
  return { sketch: artifact.sketch, fqbn: artifact.fqbn, buildDir: artifact.buildDir, platform: artifact.platform, artifacts: artifact.artifacts, ...(artifact.data ? { data: artifact.data } : {}) };
}

export async function simulate(ctx, req) {
  /* 运行期间占用用到的构建目录（缺省位置的受容量淘汰管理）：核对产物到引擎读完镜像之间不会被淘汰或 gc 移走 */
  const held = [];
  const hold = async (dir) => { held.push(await useBuildDir(ctx.env, dir, { signal: req.signal, log: ctx.log })); };
  try { return await simulateHeld(ctx, req, hold); } finally { await Promise.all(held.map((release) => release())); }
}

async function simulateHeld(ctx, req, hold) {
  acceptEarlyStimuli(req.control);
  ctx = withSignal(ctx, req.signal); // 取消贯穿到平台、工具与仿真引擎的下载、解包与等锁
  const policy = policyOf(req.unsupported);
  const seed = seedOf(req.seed);
  if (req.clockProfile !== undefined && !CLOCK_PROFILES.includes(req.clockProfile)) {
    throw fail('USAGE', `clockProfile must be ${CLOCK_PROFILES.join(' or ')}, got ${JSON.stringify(req.clockProfile)}`, { exit: EXIT.USAGE });
  }
  const wifiProbe = wifiProbeOf(req.wifiProbe);
  mediaRootsOf(req.mediaRoots);
  const durationMs = req.gdb ? Infinity : parseDuration(req.duration, 2000);
  const circuit = req.circuit ? await (await loadCircuitMod()).loadCircuit(req.circuit, { mediaRoots: req.mediaRoots }) : null;
  const live = liveControl(req.control, circuit);
  const target = req.artifact ? { fqbn: req.artifact.fqbn, properties: [] } : await simTarget(ctx, req.fqbn, req.platformVersion, { gdb: Boolean(req.gdb) });
  const fqbn = target.fqbn;
  const buildFor = (wired) => buildSim(ctx, req, fqbn, Boolean(wired), target.properties);
  if (req.artifact?.buildDir) await hold(req.artifact.buildDir);
  const built = req.artifact ? await reuseArtifact(req.artifact, req, Boolean(circuit)) : await buildFor(circuit);
  if (!req.artifact) await hold(built.buildDir);
  const board = await resolveBoard(ctx, fqbn, { buildPath: built.buildDir, version: built.platform.version });
  const mcu = board.props.resolve('build.mcu'); const arch = board.id.arch;
  const chip = board.props.resolve('build.chip');
  const gdbMode = Boolean(req.gdb);
  const renode = engineFor(arch, mcu, chip, { gdb: gdbMode }) ? null : (await loadRenodeMod()).renodeProfile(board);
  const engine = engineFor(arch, mcu, chip, { gdb: gdbMode }) ?? (renode ? 'renode' : null);
  if (!engine) {
    throw fail('SIM_UNSUPPORTED', `no simulator for ${mcu} (${board.fqbn}) yet`, {
      exit: EXIT.ENV, details: { supported: { avr: [...AVR_MCU_NAMES], esp32: [...new Set([...ESPEMU_CHIP_NAMES, ...QEMU_CHIP_NAMES])], esp8266: [...ESP8266_MCU_NAMES], rp2040: [...RP2040_CHIP_NAMES], renode: ['STM32F1', 'STM32F4', 'SAMD21 (Serial1)', 'UNO R4 WiFi', 'Due (SAM3X8E)', 'Wio Terminal (Serial1)'] } },
    });
  }
  const plan = planCircuit({ engine, circuit, gdb: req.gdb, renode, policy });
  /* 电路接不上时运行的是设备构建：带替身的固件没有主机应答，会停在第一次被接管的调用上。
   * 带替身的产物在这里不能用，也不偷偷重建：如实要求调用方按无电路重新准备 */
  if (plan.circuit !== circuit && req.artifact) {
    throw fail('SIM_ARTIFACT_STALE', `simulation artifact cannot be reused: ${engine} cannot host this circuit, so the run needs the build without the device shim`, {
      exit: EXIT.USAGE, details: { engine, code: plan.code }, fix: 'call prepareSimulation with wired: false and simulate without the circuit',
    });
  }
  const r = plan.circuit === circuit ? built : await buildFor(null);
  if (r !== built) await hold(r.buildDir);
  if (req.cpu && engine !== 'esp-emu') throw fail('SIM_CPU_UNSUPPORTED', `${engine} has no CPU sampling`, { exit: EXIT.USAGE, details: { engine }, fix: 'cpu sampling works on the esp-emu engine (ESP32/C3/C5/C6/H2/P4/S3)' });
  if (req.gdb && !GDB_ENGINES.has(engine)) throw fail('SIM_GDB_UNSUPPORTED', `${engine} has no GDB server`, { exit: EXIT.USAGE, fix: `debugging works on ${[...GDB_ENGINES].join(', ')} engines` });
  const project = path.basename(r.artifacts.find((a) => a.name.endsWith('.elf'))?.name ?? '', '.elf');
  const debug = req.gdb ? await gdbHint(ctx, board, path.join(r.buildDir, `${project}.elf`), req.gdb) : null;
  ctx.log.step(`simulate ${project} on ${engine} (${mcu}) ${debug ? `with GDB on :${req.gdb} until stopped` : `for ${durationMs} ms`}`);
  if (debug) ctx.log.info(`  connect: ${debug.command}`);
  noteUnsupported(ctx, plan.unsupported);
  const elfFile = path.join(r.buildDir, `${project}.elf`);
  const audit = plan.circuit ? await auditFirmware({ mcu, engine, elfFile, circuit: plan.circuit }) : NO_AUDIT;
  const radios = await linkedRadios({ mcu, elfFile });
  for (const w of audit.warnings) ctx.log.info(`warning: ${w.message}`);
  const { flashImage, stored } = await composeFlash(engine, r, project, plan.circuit ? provisionedStation(plan.circuit) : null);
  const firmware = await firmwareOf({ engine, r, project, flashImage });
  const s = session(req); const binder = worldBinder(ctx, plan.circuit, req, audit, policy, live, s.stop, wifiProbe);
  s.clock(() => binder.world?.port.nowUs());
  const aliases = plan.circuit ? await readBoardPins(board) : new Map();
  const clockProfile = resolveClockProfile({ engine, mcu, fqbn: req.artifact?.requestedFqbn ?? req.fqbn ?? r.fqbn, clockProfile: req.clockProfile });
  let out; let stoppedBy;
  try { out = await runEngine(engine, { ctx, r, board, project, mcu, chip, renode, durationMs, aliases, onSerial: s.onSerial, signal: s.signal, gdb: req.gdb, attach: binder.attach, realtime: req.realtime, eeprom: req.eeprom, flashImage, cpu: req.cpu, seed, clockProfile }); } finally { stoppedBy = s.end(); }
  /* 引擎自己提前停下（墙钟上限、事件上限）时以引擎的原因为准，会话层的默认 'duration' 不覆盖它 */
  if (stoppedBy === 'duration') stoppedBy = out.stoppedBy ?? binder.world?.port.stopped?.stoppedBy ?? stoppedBy;
  const { startup, ...ran } = out;
  return verdict({
    engine, fqbn: r.fqbn, ...ran, stoppedBy, clock: CLOCKS[engine], firmware, ...(debug ? { gdb: debug } : {}), ...(r.data ? { data: r.data } : {}),
    ...circuitResult(binder.world, plan), ...bootResult(binder.world, plan, startup), ...sleepResult(binder.world), ...noteSeed(ctx, req, randomResult(binder.world, engine)),
    ...warningsOf(ctx, audit, binder.world, radios), ...radioResult(radios, binder.world, plan.circuit, stored),
    ...s.timeline(),
  }, req.expect);
}

/* 启动事实：固件最后一次启动后是否走到了 setup()。给了电路就有：ESP 族由替身在 setup() 入口报到（level library，见 esp/boot.mjs）；
 * 别的引擎没有这条报到，整块电路接不上时跑的是不带替身的设备构建，都如实 setup: null + level 'unverifiable'，不从串口文本猜 */
export function bootResult(world, plan, startup = null) {
  if (!plan.declared) return {};
  if (world?.port.boot) return { boot: world.port.boot.report() };
  const reason = world
    ? `${world.port.engine} does not report when the firmware enters setup(); only the ESP32 firmware shim does`
    : 'the circuit could not be attached, so the firmware ran without the shim that reports entering setup()';
  return { boot: { level: 'unverifiable', setup: null, reason, ...(startup ? { startup } : {}) } };
}

/* AVR 的 bootloader：仿真装进 Flash 的是 sketch 的 .hex（不含 bootloader），复位向量直接进 sketch，bootloader 一条指令都不执行。
 * 上电时各 bootloader 实际做什么只能看它自己的源码（HOST_CONTRACT §4.1 boot.startup），这里不按文件名猜，只如实说明没有执行 */
export function avrBootloaderFact(file) {
  return file
    ? { file, executed: false, reason: 'the simulator loads the sketch image only; the reset vector enters the sketch directly, so whatever the bootloader does after a reset (see its source) is not simulated' }
    : { file: null, executed: false, reason: 'the board definition names no bootloader' };
}

/* 深度睡眠事实：只有接管了深睡的端口（esp-emu 接电路）才有，每次入睡的起止时刻、唤醒源与快进（esp/sleep.mjs）；其余引擎不接管，simCapabilities 的 lifecycle.deepSleep 如实 supported: false */
export function sleepResult(world) {
  return world?.port.sleep ? { sleep: world.port.sleep.report() } : {};
}

/* 射频事实：linked 来自 ELF（不接电路也有）；wifi 是替身上报的运行时事实（固件交给驱动的凭据、关联结果），只有接了电路、替身链进固件时才看得到。
 * 每条 STA 凭据带 matches：SSID 相同、口令对得上（open 热点要求固件不带口令）的 wifi-ap 设备 id（宿主据此如实说明“固件连的是 X，虚拟热点是 Y”，或按 wifiAp 配好热点再跑） */
export function radioResult(radios, world, circuit, stored = null) {
  if (!radios) return {};
  const linked = radios.uses;
  const seeded = stored ? { seeded: true, device: stored.device, ssid: stored.ssid, auth: stored.auth, partition: stored.partition } : { seeded: false };
  const aps = (circuit?.devices ?? []).filter((d) => d.type === 'wifi-ap').map((d) => ({ device: d.id, ssid: d.params.ssid, password: d.params.password, auth: d.params.auth }));
  if (!world) return { radio: { linked, wifi: { observable: false, reason: 'runtime Wi-Fi facts come from the firmware shim, which is linked only when the simulation has a circuit' } } };
  if (linked.some((l) => l.use === 'wifi') && !radios.wifiObserved) {
    return { radio: { linked, wifi: { observable: false, reason: 'the firmware drives Wi-Fi without the Arduino WiFi library, so the shim does not observe its credentials or connection events', stored: seeded, virtualAps: aps } } };
  }
  const facts = world.port.radio.report();
  /* source：驱动当前配置原样交回、且就是预置进存储的那套 → 'stored'（WiFi.begin() 不带参数、WiFiManager 用存储凭据）；其余是固件自己给的 */
  const sourceOf = (c) => (c.unchanged && stored && c.ssid === stored.ssid && c.password === stored.password ? 'stored' : 'firmware');
  const credentials = facts.credentials.map((c) => (c.interface === 'sta' ? { ...c, source: sourceOf(c), matches: aps.filter((a) => credentialMatchesAp(c, a)).map((a) => a.device) } : c));
  return { radio: { linked, wifi: { observable: true, ...facts, credentials, stored: seeded, virtualAps: aps } } };
}

/* 每个能接电路的引擎的端口能力：数据来自各引擎自己导出的同一张表（建端口时用的也是它） */
const ENGINE_CAPS = {
  avr8js: async ({ mcu }) => { const { AVR_MCUS, avrCaps } = await loadAvrMod(); return avrCaps(AVR_MCUS[mcu]); },
  rp2040js: async () => (await loadRp2040Mod()).RP2040_CAPS,
  renode: async ({ renode }) => (await loadRenodeSessionMod()).stm32Caps(renode.series),
  'esp-emu': ({ mcu }) => espCaps(mcu),
  'esp8266-wasm': () => esp8266Caps(),
  qemu: ({ mcu }) => espCaps(mcu),
};

/* 生命周期来自可接入的设备端口与引擎已建模的存储；宿主无需按引擎名称猜测。 */
async function lifecycleOf({ engine, mcu, circuit }) {
  const eeprom = engine === 'avr8js' ? { size: (await loadAvrMod()).AVR_MCUS[mcu].eeprom.bytes, preset: true, preservedOnPowerCycle: true } : null;
  const power = circuit.supported ? { supported: true } : { supported: false, reason: circuit.reason ?? 'no simulator or device port for this board' };
  const shim = (engine === 'esp-emu' || engine === 'qemu') && circuit.supported;
  const esp8266Shim = engine === 'esp8266-wasm' && circuit.supported;
  /* 接电路的 ESP32 与 ESP8266 在同一次运行里跨整机断电保留已提交的 Flash：QEMU 共用一份私有可写镜像，esp-emu 与 esp8266-wasm 断电时保存 Flash 状态再冷启动 */
  const flash = shim || esp8266Shim;
  return {
    reset: { supported: false, reason: 'the public stimulus API has no independent reset operation' },
    deepSleep: engine === 'esp-emu' && circuit.supported ? deepSleepCaps(mcu) : { supported: false, fastForward: false, reason: deepSleepGap(engine, circuit) },
    lightSleep: engine === 'esp-emu' && circuit.supported ? lightSleepCaps(mcu) : { supported: false, fastForward: false, reason: lightSleepGap(engine, circuit) },
    firmwareRestart: shim
      ? { reported: engine === 'esp-emu', panics: true, requires: 'circuit', level: 'library', via: 'hal-shim', ...(engine === 'qemu' ? { reason: 'QEMU restarts the firmware inside its process; panics are reported, restarts are not seen' } : {}) }
      : esp8266Shim
        ? { reported: true, panics: false, requires: 'circuit', level: 'library', via: 'hal-shim', reason: 'ESP8266 WASM reports soft and watchdog resets; panics print to serial without a structured panic frame' }
        : { reported: false, panics: false, reason: 'firmware restarts and panics are reported by the ESP32 / ESP8266 firmware shims only' },
    powerCycle: { ...power, preservesStorage: flash || Boolean(eeprom?.preservedOnPowerCycle) },
    devicePower: { ...power },
    storage: {
      eeprom,
      flash: { preservedOnPowerCycle: flash, ...(flash ? {} : { reason: 'Flash changes are not preserved across public power cycles' }) },
    },
  };
}

function deepSleepGap(engine, circuit) {
  if (!circuit.supported) return circuit.reason ?? 'no simulator or device port for this board';
  if (engine === 'esp-emu') return 'deep sleep is taken over by the firmware shim, which is linked only when the simulation has a circuit';
  if (engine === 'qemu') return 'classic ESP32 runs on QEMU with a wall clock; deep sleep is left to ESP-IDF and is not fast-forwarded';
  return `${engine} has no deep-sleep model`;
}

function lightSleepGap(engine, circuit) {
  if (!circuit.supported) return circuit.reason ?? 'no simulator or device port for this board';
  if (engine === 'esp-emu') return 'light sleep is observed by the firmware shim, which is linked only when the simulation has a circuit';
  if (engine === 'qemu') return 'classic ESP32 runs on QEMU with a wall clock; esp_light_sleep_start is left to ESP-IDF and is neither recorded nor fast-forwarded';
  return `${engine} has no light-sleep model`;
}

/* 随机数种子的能力：ESP32 族（带替身的两个引擎）接电路时 simulate({seed}) 决定固件的硬件随机数序列；时序是否也可复现取决于时钟（esp-emu 可控，QEMU 墙钟）。
 * 其余引擎不声明可复现性，只说明种子为什么不适用 */
function randomCaps(engine, missing) {
  if (!SEEDED_ENGINES.has(engine)) return { seed: { supported: false, reason: engine ? unseeded(engine) : missing } };
  const { controlled, reason } = CLOCKS[engine];
  const sources = engine === 'esp8266-wasm' ? ['os_random', 'os_get_random'] : [...SEEDED_ENTRIES];
  return {
    seed: { supported: true, default: DEFAULT_SEED, requires: 'circuit', level: 'library', via: 'hal-shim', sources },
    reproducible: { sequence: true, timing: controlled, ...(reason ? { reason } : {}) },
  };
}

/**
 * 按 FQBN 查仿真能力，不编译、不运行固件：只读本地已安装平台（平台未装直接报 PLATFORM_NOT_INSTALLED，绝不隐式下载或安装归档）。
 * @returns {{schema, fqbn, mcu, engine: string|null, reason?, clock: {controlled, reason?}|null, circuit: {supported, code?, reason?}, capabilities: string[], deviceTypes: string[], eeprom: {size}|null, lifecycle, random}}
 *   capabilities 是电路能用的端口能力（circuit.supported 为 false 时为空），deviceTypes 是需求全部被满足的设备类型；时钟与 simulate 结果的 clock 同源（CLOCKS）。
 *   random：{seed: {supported: true, default, requires: 'circuit', level, via, sources}, reproducible: {sequence, timing, reason?}} | {seed: {supported: false, reason}}（见 randomCaps）。
 */
export async function simCapabilities(ctx, { fqbn, platformVersion, signal }) {
  ctx = withSignal(ctx, signal);
  throwIfAborted(ctx.signal, 'simCapabilities');
  const board = await resolveBoard(ctx, fqbn, { version: platformVersion, install: false });
  const mcu = board.props.resolve('build.mcu'); const chip = board.props.resolve('build.chip');
  const native = engineFor(board.id.arch, mcu, chip);
  const renode = native ? null : (await loadRenodeMod()).renodeProfile(board);
  const engine = native ?? (renode ? 'renode' : null);
  const base = { schema: 'iterb.sim-capabilities/1', fqbn: board.fqbn, mcu: mcu || chip || null };
  if (!engine) {
    const circuit = { supported: false, code: 'SIM_UNSUPPORTED' }; const reason = `no simulator for ${mcu || chip || board.id.board} (${board.fqbn}) yet`;
    return { ...base, engine: null, reason, clock: null, circuit, capabilities: [], deviceTypes: [], eeprom: null, lifecycle: await lifecycleOf({ engine, mcu, circuit }), random: randomCaps(engine, reason) };
  }
  const gap = circuitGap(engine, renode);
  const capabilities = gap ? [] : await ENGINE_CAPS[engine]({ mcu, renode });
  const deviceTypes = gap ? [] : [...(await loadDevicesMod()).DEVICE_TYPES.values()].filter((d) => d.needs.every((cap) => capabilities.includes(cap))).map((d) => d.type);
  const circuit = gap ? { supported: false, code: gap.code, reason: gap.reason } : { supported: true };
  const lifecycle = await lifecycleOf({ engine, mcu, circuit });
  return {
    ...base, engine, clock: CLOCKS[engine], circuit,
    capabilities, deviceTypes, eeprom: lifecycle.storage.eeprom ? { size: lifecycle.storage.eeprom.size } : null, lifecycle, random: randomCaps(engine),
  };
}

/* CMake 工程（CubeMX 等）没有板卡定义：芯片来自 .ioc 或 --chip，电路里写芯片引脚名 */
export async function simulateCmake(ctx, req) {
  acceptEarlyStimuli(req.control);
  ctx = withSignal(ctx, req.signal);
  const policy = policyOf(req.unsupported);
  seedOf(req.seed);
  mediaRootsOf(req.mediaRoots);
  const durationMs = req.gdb ? Infinity : parseDuration(req.duration, 2000);
  const circuit = req.circuit ? await (await loadCircuitMod()).loadCircuit(req.circuit, { mediaRoots: req.mediaRoots }) : null;
  const live = liveControl(req.control, circuit);
  /* STM32 全部走 Renode 桥，McuPort 总在；这里只剩 --gdb 与 --circuit 互斥 */
  const plan = planCircuit({ engine: 'renode', circuit, gdb: req.gdb, renode: { series: true }, policy });
  if (req.eeprom !== undefined) throw fail('SIM_EEPROM_UNSUPPORTED', 'renode has no EEPROM model; eeprom presets run on AVR boards (avr8js)', { exit: EXIT.ENV, details: { engine: 'renode' } });
  const r = await (await loadCmakeMod()).buildCmake(ctx, { sketch: req.sketch, buildDir: req.buildDir, buildType: req.buildType, defines: req.defines, toolchainFile: req.toolchainFile, signal: req.signal });
  const chip = req.chip ?? r.chip; const series = seriesOf(chip);
  if (!series) {
    throw fail('SIM_UNSUPPORTED', chip ? `no simulator for ${chip} yet` : 'this CMake project does not say which chip it targets', {
      exit: EXIT.ENV, fix: chip ? 'CMake projects simulate on STM32F1 and STM32F4' : 'add --chip STM32F407VE, or keep the CubeMX .ioc next to CMakeLists.txt', details: { chip, supported: ['STM32F1', 'STM32F4'] },
    });
  }
  const elf = r.artifacts.find((a) => a.name.endsWith('.elf'))?.path;
  if (!elf) throw fail('SIM_IMAGE_MISSING', 'the CMake build produced no .elf', { exit: EXIT.ENV, details: { artifacts: r.artifacts.map((a) => a.name) } });
  const debug = req.gdb ? { port: req.gdb, elf, command: `arm-none-eabi-gdb "${elf}" -ex "target remote localhost:${req.gdb}"` } : null;
  ctx.log.step(`simulate ${path.basename(elf, '.elf')} on renode (${chip}) ${debug ? `with GDB on :${req.gdb} until stopped` : `for ${durationMs} ms`}`);
  if (debug) ctx.log.info(`  connect: ${debug.command}`);
  const firmware = { elf: await fingerprint(elf) };
  const s = session(req); const binder = worldBinder(ctx, plan.circuit, req, NO_AUDIT, policy, live, s.stop);
  s.clock(() => binder.world?.port.nowUs());
  let out; let stoppedBy;
  try { out = await (await loadRenodeSessionMod()).runStm32({ ctx, series, elf, durationMs, onSerial: s.onSerial, signal: s.signal, gdb: req.gdb, attach: binder.attach, realtime: req.realtime, simtime: simtimeFor(ctx, 'renode', durationMs) }); } finally { stoppedBy = s.end(); }
  if (stoppedBy === 'duration') stoppedBy = out.stoppedBy ?? binder.world?.port.stopped?.stoppedBy ?? stoppedBy;
  return verdict({ engine: 'renode', chip, ...out, stoppedBy, clock: CLOCKS.renode, firmware, ...(debug ? { gdb: debug } : {}), ...circuitResult(binder.world, plan), ...bootResult(binder.world, plan), ...noteSeed(ctx, req, randomResult(binder.world, 'renode')), ...warningsOf(ctx, NO_AUDIT, binder.world), ...s.timeline() }, req.expect);
}

/* 审计的警告启动前已打到日志；运行中才知道的（如接了设备却没人打开的串口、I2C 地址冲突）在这里补上 */
function warningsOf(ctx, audit, world, radios = null) {
  const late = [...(world?.port.runWarnings?.() ?? []), ...(world?.warnings() ?? [])];
  /* 经典蓝牙没有模型：链进了就说（不接电路也说）；接了电路时带上虚拟控制器拒绝的 BR/EDR 命令 */
  const classic = radios ? classicBluetoothWarning(radios.uses, world?.port.ble?.refusedCommands() ?? null) : null;
  if (classic) late.push(classic);
  for (const w of late) ctx.log.info(`warning: ${w.message}`);
  const warnings = [...audit.warnings, ...late];
  return warnings.length ? { warnings } : {};
}
