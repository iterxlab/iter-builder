/**
 * [INPUT]: 依赖 Espressif 官方 esp-emulator 的 WASM 发布包（Apache-2.0，固定版本与 sha256，运行时下载），
 *          store/download、store/extract，core/config 的目录，../esp/port 的 createEspPort / CAP_DIRECT_GPIO_INPUT / CAP_FAST_CLOCK_80MHZ，../esp/cpu-trace 的 createCpuTrace / functionAt 与 ../esp/link-audit 的 elfFunctionsFromFile / needsAppElf，../world/port 的 runPort，../simtime 的 NO_SIMTIME。
 * [OUTPUT]: 对外提供 ESPEMU_CHIPS、FAST_CLOCK_80_CHIPS、ensureEspEmu(ctx) → {js, wasm}、espEmuModule(ctx) → 引擎实际使用的那份 esp_emu 模块（已初始化，模拟器日志接到运行日志）、parseFaultReport(text, atUs) → {at, reason, pc, backtrace: [{pc, function, file, line}], report}（esp-emu fault_report() 的结构化事实，结果的 fault）、enrichFaultReport(fault, functions)（跳过 load_app_elf 时按 ELF 函数表补齐回溯函数名）、
 *           runEspEmu（无头：串口 + GPIO 时间线）、runEspEmuPort（接电路：McuPort + 固件替身，支持 clockProfile）→ {serial, pins, simulatedMs, fault?, cpu?}（fault：模拟器停机时才有；cpu: true 时带 CPU 采样，见 esp/cpu-trace）、
 *           createEmuPort({makeEmulator, emit, chip, aliases, seed?, trace?, clockProfile?}) → {port, flush, free, fault}（fault()：模拟器停机的故障，没有为 null；flush：运行结束时交出最后一个网格点之后攒下的固件输出；接电路的端口；makeEmulator(image?) 用给定整片 Flash 冷启动一个模拟器，缺省为构建产物的初始镜像；整机断电时端口取 flash_state() 留作这次运行的当前 Flash，再上电交给 makeEmulator；固件自己重启记作 port.boot 的一次新启动并重放外部引脚输入；seed 是运行种子，交给端口的 port.random，见 esp/random；free 之后时钟停在最后的仿真时刻，运行结束时的最终发布与结束时断言用这一刻）。
 * [POS]: sim 的 ESP 新一代引擎；进程内跑 ESP32/C3/C5/C6/H2/P4/S3 的合并 Flash 镜像，按芯片时间（cycles()）与动态频率（cycles_per_us() / emulated_us()）计时，每步用 run_until 走到截止（等待中断时快进也不越过截止，越过即 SIM_UNSUPPORTED），
 *        仅在固件链进无线协议栈时按需调用 load_app_elf（非射频固件跳过解析；若发生 CPU 停机故障则按 ELF 函数表补齐回溯符号）；无联合仿真设备挂载（!cosim.attached）时热循环跳过所有 cosim 跨 WASM 查询；
 *        串口逐批收集，GPIO 输出寄存器逐批比对得到电平时间线；接电路时批大小受最早的输入阶段定时器（刺激、设备定时器、发布、总线节拍）、时间片边界与终点限制，观测不切批、批后按各自时刻补读（hw.observeAcross → McuPort.observeBefore）；主机对固件输出的处理只在批网格点（这次启动以来走过的周期数的 BATCH 整数倍）与固件请求复位 / 模拟器停机的那一刻发生，
 *        Wi-Fi 凭据：set_wifi_auth 的口令同时给内建软 AP 与内建客户端（加入固件自己的软 AP，虚拟手机 wifi-client）；两种设备口令不同时 SIM_UNSUPPORTED。
 *        截止只决定一步跑到哪：主机回复、入睡、固件重启、Wi-Fi 帧、CPU 采样的时刻只由固件自己的周期数决定，加不加观测逐周期相同（HOST_CONTRACT §4.1 clock）；整机断电前（hw.transitionPower）与运行结束（flush）交出最后一个网格点之后攒下的输出；WiFi/BLE/RMT 等外设由模拟器自身建模（接电路时 Wi-Fi 设备的 via 因此是 'esp-emu-radio'）。
 *        接电路时深度睡眠由替身接管（../esp/sleep.mjs 的 DeepSleep，port.sleep）：入睡后模拟器实例留着（Flash 在它里面）但不再执行，hw.halted() 为真，时钟（clockUs，与醒着时同一个量）由运行循环按事件推进到下一个定时器；醒着时每批只请求截止前能完成的整周期，深睡与截止调度共用这一个时钟；
 *        模拟器自己能睡的（原生睡眠：C3 只配定时唤醒，../esp/sleep.mjs 的 ESPEMU_NATIVE_WAKE）不停住：hw.halted() 同样为真，run_until 按 SLEEP_BATCH 网格照常走，模拟器在 RTC 定时器到点时请求复位，那一刻是唤醒。
 *        原生浅睡（C3 只配定时唤醒，ESPEMU_NATIVE_LIGHT_WAKE）：入睡后到快进窗口终点（port.sleep.lightCoarseUntilUs 之前的批网格点）hw.halted() 为真、按 SLEEP_BATCH 请求，之后逐批推进，模拟器叫醒芯片、固件发 e 帧。
 *        模拟器自己的日志（1.2.0 起经胶水层的 console）：胶水层以模块作用域的 console 载入，每行交给正在调用模拟器的那次运行的 ctx.log（verbose，error 级走 info），不进 stdout。
 *        整机断电释放模拟器实例，断电前先取 flash_state()（esp-emu 1.0.0 起有，实测 C3/S3 带回固件已提交的 Preferences 写入）；再上电用它冷启动，所以同一次运行里已提交的 Flash 写入跨断电保留，新的一次运行仍从初始镜像开始，构建产物不改写。
 *        panic 不拦截（set_panic_intercept(false)，见下方“故障”）：固件自己打印 Guru Meditation 并复位，与硅片相同；模拟器停机的 CPU 故障以结果的 fault 与 stoppedBy 'fault' 结束运行。
 *        唤醒是 restart()（软件复位，Flash 保留）+ 重新交给固件外部输入；固件自己复位（needs_restart）记作 port.boot.restart('firmware')，深睡唤醒记作 'deep-sleep'。
 *        两条运行路径都按 simtime 报告仿真时刻；无头循环每 YIELD_MS 让出一次事件循环（与 runPort 相同），运行中的进度事件、宿主取消才送得到。
 *        随机数寄存器（esp-emu 0.51.0 实测）：新进程里第一个模拟器实例读到的序列每次相同，同一进程里再建一个实例读到的是另一串——它的状态属于已加载的 WASM 模块，不随实例重置，
 *        所以不带替身的固件在同一进程里连跑几次、或一次运行里关电再开电，硬件随机数都不同。接电路时替身把固件的硬件随机数换成由运行种子决定的序列（esp/random），不再读这个寄存器。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dirs } from '../../core/config.mjs';
import { fail, EXIT } from '../../core/errors.mjs';
import { exists, sha256, withLock, writeFileAtomic, writeJsonAtomic } from '../../core/fsx.mjs';
import { download } from '../../store/download.mjs';
import { extractArchive } from '../../store/extract.mjs';
import { createCpuTrace, functionAt } from '../esp/cpu-trace.mjs';
import { elfFunctionsFromFile, needsAppElf } from '../esp/link-audit.mjs';
import { createEspCosim } from '../esp/cosim.mjs';
import { CAP_DIRECT_GPIO_INPUT, CAP_FAST_CLOCK_80MHZ, createEspPort } from '../esp/port.mjs';
import { DeepSleep, ESPEMU_NATIVE_LIGHT_WAKE, ESPEMU_NATIVE_WAKE, LIGHT_SLEEP_GAP } from '../esp/sleep.mjs';
import { PHASE, runPort } from '../world/port.mjs';
import { NO_SIMTIME, stallError, stallWatch } from '../simtime.mjs';

const RELEASE = {
  version: '1.6.0',
  url: 'https://github.com/espressif/esp-emulator/releases/download/v1.6.0/esp-emu-1.6.0-wasm.tar.gz',
  checksum: 'SHA-256:781d255ed43d25341c14ee420b4c8ee2d0d80e7c4a7a2287e4abdbd0567e568b', size: 6117571,
  fileName: 'esp-emu-1.6.0-wasm.tar.gz',
};
export const ESPEMU_CHIPS = new Set(['esp32', 'esp32c3', 'esp32c5', 'esp32c6', 'esp32h2', 'esp32p4', 'esp32s3']);
export const FAST_CLOCK_80_CHIPS = new Set(['esp32', 'esp32s3', 'esp32c3']);
const HEADLESS_BATCH = 20_000;
/* 主机掌握的时钟（HOST_CONTRACT §4.1 clock；esp-emu 1.1.0 起，docs/guides/BROWSER.md “Host-controlled clock”，espressif/esp-emulator#50）：
 *   run_until(n) 最多走 n 个周期的模拟时间；CPU 在等中断（WAITI / WFI）时快进到唤醒或到 n，先到者为准，到 n 时还在等的核留在等待里，下一次调用接着等。
 *   cycles() 是芯片时间（固件的定时器数的那个钟），单核双核相同；调用之后读 cycles() 得到实际走了多少——重启请求、故障会让它提前停，不能自己加 n。
 *   所以空闲的固件照常 WAITI（两个核都可以），主机每一步直接请求到截止；越过截止（elapsed > 请求）说明模拟器没守住边界，以 SIM_UNSUPPORTED 结束。
 *   上游写明的唯一例外：ESP32-C6 的 LP 核在跑时最多越过 9 个周期（一条 LP 核指令的余下部分），这里同样如实拒绝，不放宽。 */
/* 接电路时的批网格（周期）：固件可见的生效点只落在这次启动以来走过的周期数的 BATCH 整数倍上（见 createEmuPort） */
const BATCH = 4_000;
/* 模拟器自己睡眠时（esp/sleep.mjs 的原生睡眠）一次请求最多走到下一个 SLEEP_BATCH 整数倍（BATCH 的整数倍，网格点不变）：CPU 不执行，每次调用几乎不花墙钟，
 * C3 上一次 25 ms，30 分钟的睡眠约 7 万次调用。唤醒的落点（模拟器请求复位的那一周期）与请求怎么切无关的前提是请求停在 BATCH 网格上——2026-11-25 实测 esp-emu 1.2.0 C3：
 * 按 4000、4e6、1e7、4e7、1e8 周期的网格请求（中间插几个任意位置的截止）唤醒都落在同一周期，请求不对齐网格（0xffffffff、7777 一批）时落点差 200–900 周期 */
const SLEEP_BATCH = 1_000 * BATCH;
/* esp-emu 内建软 AP 的缺省 SSID（docs/guides/CLI.md --wifi-ssid 的缺省值） */
const EMU_DEFAULT_SSID = 'myssid';

/* 故障（docs/guides/BROWSER.md “Faults and firmware panics”，espressif/esp-emulator#61）：装了应用 ELF 时 esp-emu 缺省拦截固件的 panic（esp_panic_handler、abort、esp_system_abort），
 * 在入口停机，固件自己的 panic 处理不运行。这里在 load_app_elf 之前 set_panic_intercept(false)：固件的 panic 处理照常打印 Guru Meditation 并复位，与硅片相同——
 * 用户在串口里看到的就是实物会打印的内容，boot.panics / boot.restarts 记下原因、PC 与 IDF 的复位原因（'panic'），看门狗复位之类固件设计好的恢复路径照常走下去。
 * 拦截打开时运行会停在第一次 panic，这些都没有。仍会停机的只剩模拟器自己处理不了的 CPU 故障：每次调用之后查 faulted()，
 * 交出停机前的输出，把 fault_report()（原因、PC、带符号的回溯）记成结果的 fault，运行以 stoppedBy 'fault' 结束（之后的断言因没走到而 unverifiable）。 */
export function parseFaultReport(text, atUs) {
  const hex = (v) => `0x${Number(v).toString(16).padStart(8, '0')}`;
  const backtrace = [...text.matchAll(/^\s*#\d+\s+(0x[0-9a-f]+)(?:\s+in\s+(\S+)\s+\(\)(?: at (.+):(\d+))?)?\s*$/gim)]
    .map((m) => ({ pc: hex(m[1]), function: !m[2] || m[2] === '<unknown>' ? null : m[2], file: m[3] ?? null, line: m[4] ? Number(m[4]) : null }));
  const pc = /\bPC=(0x[0-9a-f]+)/i.exec(text)?.[1];
  return {
    at: Math.round(atUs / 100) / 10,
    /* 报告的第一行就是原因：固件中止（'Firmware abort: Store access fault'）或 CPU 故障本身 */
    reason: text.trim().split(/\r?\n/, 1)[0].replace(/^Firmware abort:\s*/, '') || null,
    pc: pc ? hex(pc) : null,
    backtrace,
    report: text,
  };
}

/** 跳过 load_app_elf 时若发生 CPU 停机故障，按 ELF 函数表补齐回溯中缺失的函数名。 */
export function enrichFaultReport(fault, functions) {
  if (!fault || !functions?.length) return fault;
  const backtrace = fault.backtrace.map((frame) => {
    if (frame.function || !frame.pc) return frame;
    const fn = functionAt(functions, Number(frame.pc));
    return fn ? { ...frame, function: fn } : frame;
  });
  return { ...fault, backtrace };
}
const YIELD_MS = 8;
const tickOver = () => new Promise(setImmediate);

export async function ensureEspEmu(ctx) {
  const dir = path.join(dirs(ctx.env).packages, 'espressif', 'tools', 'esp-emu-wasm', RELEASE.version);
  const files = { js: path.join(dir, 'www', 'pkg', 'esp_emu.js'), wasm: path.join(dir, 'www', 'pkg', 'esp_emu_bg.wasm') };
  if (await exists(files.wasm)) return files;
  await withLock(`${dir}.lock`, async () => {
    if (await exists(files.wasm)) return;
    const archive = await download(RELEASE, ctx);
    ctx.log.step(`install esp-emu ${RELEASE.version} (WASM)`);
    await extractArchive(archive, dir, { signal: ctx.signal });
    await writeJsonAtomic(path.join(dir, 'iterb.json'), { kind: 'tool', name: 'esp-emu-wasm', version: RELEASE.version, checksum: RELEASE.checksum });
  }, { signal: ctx.signal, log: ctx.log });
  if (!(await exists(files.wasm))) throw fail('SIM_ENGINE_BROKEN', `esp-emu installed but ${files.wasm} is missing`, { exit: EXIT.ENV });
  return files;
}

/* 输出寄存器 & 输出使能 → 每个输出引脚的电平；与上一批比对，变化写进时间线（不接电路时的无头模式） */
function trackGpio(state, prev, ms, pins) {
  for (let word = 0; word < 2; word++) {
    const enabled = state[2 + word] >>> 0; const out = state[word] >>> 0;
    const changed = ((out ^ prev[word]) & enabled) >>> 0;
    for (let bit = 0; changed >>> bit; bit++) {
      if ((changed >>> bit) & 1) pins.push({ ms: Math.round(ms * 1000) / 1000, pin: `GPIO${word * 32 + bit}`, level: (out >>> bit) & 1 });
    }
    prev[word] = out;
  }
}

/* esp-emu 自己的日志（1.2.0 起）：WASM 里的 log 经胶水层的 console.log / console.warn / console.error 输出（docs/guides/BROWSER.md：浏览器版的日志进浏览器控制台，info 及以上），
 * 胶水层引用的是全局 console——在 Node 里 console.log 写进 stdout，--json 时 stdout 只该有一个信封（HOST_CONTRACT §2），宿主读到的就不再是 JSON；没有设置日志级别的接口。
 * 日志是模拟器自己的诊断事实，属于运行日志：胶水层作为模块载入时在它自己的作用域里绑定一个 console（源码其余部分原样，不改语义），把每一行交给正在调用模拟器的那次运行的 ctx.log——
 * error 级（Rust panic 的消息等）走 info，其余走 verbose（--verbose 可见）。模拟器只在被调用时同步执行，所以“正在调用的那次运行”就是日志的归属：
 * 每个模拟器实例的方法在调用期间把 logSink 设成自己那次运行的日志出口（同一进程里并行的两次运行各归各的）。 */
let logSink = null;
const CONSOLE_BINDING = [
  'let __iterbLog = null; export const __iterbSetLog = (f) => { __iterbLog = f; };',
  'const console = { log: (v) => __iterbLog?.("log", v), info: (v) => __iterbLog?.("log", v), warn: (v) => __iterbLog?.("warn", v), error: (v) => __iterbLog?.("error", v) };',
  '',
].join('\n');
const runLog = (log) => (level, value) => {
  const line = `esp-emu: ${String(value)}`;
  if (level === 'error') log.info(line); else log.verbose(line);
};

/* 内容寻址包装文件：在 esp_emu.js 同目录生成 esp_emu.iterb-wrapped.<sha256前12位>.mjs（仅在不存在或内容不匹配时原子落盘），
 * 经 file:// URL 导入让 V8 字节码缓存生效；若目录不可写则回退 data: URL（CONSOLE_BINDING / __iterbSetLog 语义不变）。 */
async function wrappedModuleUrl(files, source) {
  const hash = sha256(source).slice(0, 12);
  const wrapped = path.join(path.dirname(files.js), `esp_emu.iterb-wrapped.${hash}.mjs`);
  try {
    const st = await fs.stat(wrapped).catch(() => null);
    if (st && !st.isFile()) return null;
    const existing = st ? await fs.readFile(wrapped, 'utf8').catch(() => null) : null;
    if (existing !== source) await writeFileAtomic(wrapped, source);
    return pathToFileURL(wrapped).href;
  } catch {
    return null;
  }
}

/* esp_emu.js 的初始化（wasm-bindgen 的 __wbg_init）只在开头检查“已初始化”，之后 await 编译：同一进程里两个 simulate 并发启动时
 * 两次调用都通过检查、各自实例化一份 WASM，模块全局的 wasm 最后指向后完成的那份；在两次初始化之间已创建的模拟器，之后的调用
 * 会落到另一份实例上（实测：并发跑两个 C3 仿真时，按线性内存定位固件 RAM 约一半落在 4.7 MB 的空实例里，真正的在 43 MB 那份）。
 * 所以同一份 esp_emu.js 只载入、初始化一次，所有调用方共用这一个 Promise；失败时清掉以便重试。 */
const modules = new Map();
function loadModule(files) {
  if (!modules.has(files.js)) {
    modules.set(files.js, (async () => {
      const [jsText, wasmBytes] = await Promise.all([fs.readFile(files.js, 'utf8'), fs.readFile(files.wasm)]);
      const source = CONSOLE_BINDING + jsText;
      const url = await wrappedModuleUrl(files, source);
      const mod = await import(url ?? `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
      mod.__iterbSetLog((level, value) => logSink?.(level, value));
      await mod.default({ module_or_path: wasmBytes });
      return mod;
    })().catch((e) => { modules.delete(files.js); throw e; }));
  }
  return modules.get(files.js);
}

/** 引擎实际使用的那份 esp_emu 模块（已初始化、日志已接到运行日志）：剖析脚本在它的 WasmEmulator.prototype 上套计时，在创建模拟器之前套上的对引擎的实例同样生效 */
export async function espEmuModule(ctx) { return loadModule(await ensureEspEmu(ctx)); }

/* 高频只读状态查询与纯输入镜像方法（不触发 console 日志）：直接绑定免 try/finally 与 arguments 分配 */
const DIRECT_EMU_METHODS = new Set(['cycles', 'cycles_per_us', 'emulated_us', 'faulted', 'needs_restart', 'has_default_rom', 'cosim_awaiting_device', 'gpio_set_input']);

/* 一个模拟器实例：构造与每个可能打日志的方法调用期间日志归这次运行（log 是这次运行的 ctx.log）；按实参数快路径转发免 rest 数组分配，同时兼容默认参数与 (...args) 包装 */
function wrapEmuMethod(fn, emu, sink) {
  return function (a, b, c) {
    const outer = logSink;
    logSink = sink;
    try {
      const n = arguments.length;
      if (n === 0) return fn.call(emu);
      if (n === 1) return fn.call(emu, a);
      if (n === 2) return fn.call(emu, a, b);
      if (n === 3) return fn.call(emu, a, b, c);
      return fn.apply(emu, arguments);
    } finally {
      logSink = outer;
    }
  };
}

function emulatorFor(mod, chip, log) {
  const sink = runLog(log);
  const outer = logSink;
  logSink = sink;
  let emu;
  try { emu = new mod.WasmEmulator(chip); } finally { logSink = outer; }
  const proto = mod.WasmEmulator.prototype;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name !== 'constructor' && typeof proto[name] === 'function') {
      emu[name] = DIRECT_EMU_METHODS.has(name) ? proto[name].bind(emu) : wrapEmuMethod(proto[name], emu, sink);
    }
  }
  return emu;
}

async function loadEmulator(ctx, chip, flashImage, elfFile) {
  const [mod, flashBuf, loadElf] = await Promise.all([
    espEmuModule(ctx),
    fs.readFile(flashImage),
    elfFile ? needsAppElf(elfFile) : false,
  ]);
  const elfBuf = loadElf ? await fs.readFile(elfFile) : null;
  const flash = new Uint8Array(flashBuf.buffer, flashBuf.byteOffset, flashBuf.byteLength);
  const elf = elfBuf ? new Uint8Array(elfBuf.buffer, elfBuf.byteOffset, elfBuf.byteLength) : null;
  /* image：这次冷启动装载的整片 Flash；缺省是构建产物的初始镜像（一次运行的第一次上电、无头运行），整机断电后再上电传入断电那一刻的 flash_state() */
  const makeEmulator = (image = flash) => {
    const emu = emulatorFor(mod, chip, ctx.log);
    if (!emu.has_default_rom()) throw fail('SIM_UNSUPPORTED', `esp-emu has no ROM for ${chip}`, { exit: EXIT.ENV });
    emu.load_default_rom();
    emu.set_boot_from_rom(true);
    emu.load_firmware(image);
    /* 无线协议栈要靠应用 ELF 的符号才能接到模拟控制器；非射频固件按需跳过 load_app_elf（故障时由 enrichFaultReport 补齐符号）；panic 拦截必须在 load_app_elf 之前关掉 */
    if (elf) { emu.set_panic_intercept(false); emu.load_app_elf(elf); }
    return emu;
  };
  return { makeEmulator, appElfLoaded: Boolean(elf) };
}

/* wifi_tx_drain：4 字节小端长度 + 以太网帧，可能一次多帧 */
function splitWifiFrames(raw, onFrame) {
  const buf = ArrayBuffer.isView(raw) ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : Buffer.from(raw);
  for (let at = 0; at + 4 <= buf.length;) {
    const n = buf.readUInt32LE(at);
    onFrame(buf.subarray(at + 4, at + 4 + n));
    at += 4 + n;
  }
}

/* cpu: true 时按 ELF 函数表建 CPU 采样（esp/cpu-trace）；不开时不创建，运行路径上只有一个空值判断 */
async function cpuTraceFor(cpu, elfFile, every) {
  return cpu ? createCpuTrace({ functions: elfFile ? await elfFunctionsFromFile(elfFile) : [], every }) : null;
}

/* 一次 run_until 走过的周期（cycles() 的增量）。越过请求是模拟器没守住边界（SIM_UNSUPPORTED，details.gap 'deadline-overshoot'）；
 * 一个周期都没走、又没有停机或复位请求，是模拟器停在了主机不知道的状态（BROWSER.md 列的其余提前停止原因——断点指令、等待虚拟器件应答——这里都没有用到），
 * 再请求也不会前进：两种情况都如实报错，不重试 */
function advanced(emu, before, asked, chip, atUs, deadlineUs, cosimWaiting = false) {
  const elapsed = emu.cycles() - before;
  if (elapsed > asked) {
    throw fail('SIM_UNSUPPORTED', `esp-emu ${RELEASE.version} ran ${elapsed} cycles on ${chip} for a run_until bound of ${asked} at ${atUs} µs, past the host deadline at ${deadlineUs} µs`, {
      exit: EXIT.ENV,
      details: { engine: 'esp-emu', engineVersion: RELEASE.version, chip, gap: 'deadline-overshoot', atUs, deadlineUs, asked, elapsed },
    });
  }
  if (elapsed === 0 && asked > 0 && !emu.faulted() && !emu.needs_restart() && !cosimWaiting) {
    throw fail('SIM_ENGINE_BROKEN', `esp-emu ${RELEASE.version} did not advance on ${chip} at ${atUs} µs: run_until(${asked}) ran no cycles without a fault or a restart request`, {
      exit: EXIT.ENV, details: { engine: 'esp-emu', engineVersion: RELEASE.version, chip, atUs, asked },
    });
  }
  return elapsed;
}

/* 动态频率 + 亚微秒虚拟时钟结算：
 * 频率未变且 emulated_us() 未偏离（常频下 emulated_us() 整微秒截断滞后 0~1.6 µs）时，以纪元起点 + (cycles - epochCycles) / perUs 保持亚微秒精度与零累积浮点漂移；
 * 频率切换（如 160 -> 80 / 240 MHz）或批内往返换频使 emulated_us() 偏离时，以 baseUs + emu.emulated_us() 重锚纪元（单调不回退）。 */
function advanceClock(emu, clock, after, delta) {
  const nextPerUs = emu.cycles_per_us();
  if (delta === 0 && nextPerUs === clock.perUs) return;
  if (nextPerUs !== clock.perUs) {
    const minUs = clock.clockUs + delta / Math.max(clock.perUs, nextPerUs);
    const reportedUs = clock.hasEmulatedUs ? clock.baseUs + emu.emulated_us() : clock.clockUs + delta / nextPerUs;
    clock.clockUs = Math.max(minUs, reportedUs);
    clock.epochUs = clock.clockUs;
    clock.epochCycles = after;
    clock.perUs = nextPerUs;
    return;
  }
  const cycUs = clock.epochUs + (after - clock.epochCycles) / clock.perUs;
  if (clock.hasEmulatedUs) {
    const emuUs = clock.baseUs + emu.emulated_us();
    if (emuUs > cycUs + 1 || cycUs - emuUs > 3) {
      clock.clockUs = Math.max(clock.clockUs, emuUs);
      clock.epochUs = clock.clockUs;
      clock.epochCycles = after;
      return;
    }
  }
  clock.clockUs = cycUs;
}

/* 批网格（HOST_CONTRACT §4.1 clock）：主机对固件输出的处理——行协议帧（含写回固件的回复）、用户串口、入睡、固件自己的重启、Wi-Fi 帧、CPU 采样——
 * 只在“这次启动（上电 / 唤醒）以来走过的周期数”是 BATCH 整数倍的那一刻发生；固件请求复位或模拟器停机时 run_until 提前返回，那一刻也是处理点（同样只由固件自己的周期数决定）。
 * 一步跑到哪只由可能改变固件输入的截止决定：输入阶段的定时器（刺激、设备定时器、发布、总线节拍，网格点处理输出时新排的也立刻收紧，hw.retarget）、运行循环的时间片边界与终点；
 * 观测（探针、断言、窗口采样）不截断批次（hw.observeAcross），每批之后由 McuPort.observeBefore 按各自的时刻补读——网格点之间主机侧的世界不变，补读到的正是那一刻的世界。
 * 所以 run_until 的请求序列只由固件自己的周期数与输入决定，与观测无关；固件空闲时 CPU 照常 WAITI / WFI，run_until 把等待停在请求的周期上，
 * 加不加观测都逐周期相同（test/sim/invariants-power-clock.firmware.test.mjs）。截止上生效的是该时刻的输入（引脚、串口字节由定时器在截止那一刻写进模拟器），它们属于刺激本身。
 * 网格点之间整机断电时，攒下的输出在断电生效之前交给主机（固件在断电前确实执行了它们）；运行结束时由 flush 交出最后一段。 */
export function createEmuPort({ makeEmulator, emit, chip, aliases, seed, trace = null, clockProfile = 'native' }) {
  let emu = null;
  const clock = { baseUs: 0, epochUs: 0, epochCycles: 0, clockUs: 0, perUs: 160, hasEmulatedUs: false };
  let wifi = null;
  /* 这次启动（上电 / 深睡唤醒）以来走过的周期数（网格坐标；固件自己重启不清零，网格照旧）与还没交给主机的输出 */
  let ran = 0; let pending = '';
  /* 这次运行的当前 Flash：整机断电时取模拟器的 flash_state()（固件已提交的 NVS / Preferences / 文件系统写入都在里面），再上电用它冷启动；
   * 只属于这个端口（一次运行），新的一次运行从 undefined 起 = 构建产物的初始镜像；构建产物文件从不改写 */
  let flash;
  /* 这一步的截止：运行循环给的终点，网格点处理输出时新排的输入定时器把它收紧 */
  let stopUs = Infinity;
  /* 深度睡眠（esp/sleep.mjs）：asleep 是主机接管——模拟器实例留着（Flash 内容在它里面），只是不再执行；时钟 clockUs 随运行循环按事件推进，唤醒时软件复位固件，周期基准从那一刻重新起算。
   * nativeSleep 是模拟器自己睡（原生睡眠）：照常 run_until，按 SLEEP_BATCH 的网格走，模拟器在 RTC 定时器到点时请求复位，那一刻就是唤醒（port.sleep.nativeRestart）。
   * 两种情况下 CPU 对世界都不执行（hw.halted()），运行循环按事件推进 */
  let asleep = false; let nativeSleep = false;
  const cyclesUntil = (targetUs, curCycles = emu.cycles()) => {
    const curPerUs = emu.cycles_per_us();
    if (curPerUs === clock.perUs) return Math.floor((targetUs - clock.epochUs) * clock.perUs) - (curCycles - clock.epochCycles);
    return Math.floor((targetUs - clock.clockUs) * curPerUs);
  };
  /* 原生浅睡（esp/sleep.mjs 的 lightEnter 回 [0]）：固件在模拟器里真的浅睡，到快进窗口终点（port.sleep.lightCoarseUntilUs，落到它之前的 BATCH 网格点）之前同样按 SLEEP_BATCH 请求、运行循环按事件推进；
   * 之后回到逐批推进，模拟器的 RTC 叫醒芯片、IDF 返回时固件发 e 帧，醒着的部分与平常同一网格。返回窗口里还能按大批走的周期数（0 = 不在窗口里） */
  const lightCoarse = (curCycles) => {
    const until = port.sleep.lightCoarseUntilUs;
    if (until === null || emu === null) return 0;
    const rem = cyclesUntil(until, curCycles);
    if (rem <= 0) return 0;
    const end = Math.floor((ran + rem) / BATCH) * BATCH;
    return Math.max(0, end - ran);
  };
  /* 模拟器停机的故障（结果的 fault，见文件头）；停机之后运行结束，所以一次运行最多一条 */
  let fault = null;
  /* 模拟器的 Wi-Fi 凭据（上电前生效）：set_wifi_auth 的口令同时是内建软 AP 的口令与内建客户端加入固件热点时用的口令（esp-emu 1.1.0、1.2.0 的 WASM 都没有单独的
   * --wifi-fw-ap-password 入口，见 docs/guides/NETWORKING.md “Firmware running its own soft AP”）。所以 wifi-ap 与 wifi-client 同时在场时口令必须相同（softApCredentials 在挂上时核对）；
   * 只有 wifi-client 时内建软 AP 保持模拟器缺省 SSID（myssid），口令与认证方式随虚拟手机：没有口令就是 open */
  const applyWifi = () => {
    const ap = wifi?.config; const peer = clientConfig;
    if (ap) emu.set_wifi_auth(ap.ssid, ap.password, ap.auth, 'both');
    else if (peer) emu.set_wifi_auth(EMU_DEFAULT_SSID, peer.password, peer.password ? 'wpa2-psk' : 'open', 'both');
  };
  let clientConfig = null;
  const softApCredentials = () => {
    if (wifi?.config && clientConfig && wifi.config.password !== clientConfig.password) {
      throw fail('SIM_UNSUPPORTED', `esp-emu ${RELEASE.version} (WASM) uses one passphrase for its own soft AP (wifi-ap) and for joining the firmware soft AP (wifi-client); they differ in this circuit`, {
        exit: EXIT.ENV, fix: 'give the wifi-ap and the wifi-client the same password, or simulate the two networks in separate runs',
        details: { gap: 'esp-emu-shared-wifi-passphrase' },
      });
    }
  };
  /* esp-emu 复位后 GPIO 输入寄存器默认全 1，而 McuPort.record() 初始 r.input = 0；冷启动与每次软件复位前先归零 0..63，再由 port.replayInputs() 回放实际电平，避免未登记脚硬件输入卡在 1 */
  const clearInputs = () => { for (let p = 0; p < 64; p++) emu.gpio_set_input(p, false); };
  /* 联合仿真路由器（esp/cosim.mjs）：承载 C3/C5/C6/H2/P4/S3 的模拟焊盘电压以及 S3/P4 的硬件 I2C/DVP 摄像头桥接；经典 ESP32 的 ADC 走替身 A 帧，不占焊盘 */
  let cosim = null;
  const onWifiFrame = (frame) => wifi?.onFrame?.(frame);
  /* 攒下的固件输出交给主机（行协议、串口） */
  const deliver = () => { const out = pending; pending = ''; if (out) hostlink.feed(out); };
  /* 网格点（或复位请求、停机的那一刻）：固件可见的一切主机侧效果在这里发生 */
  const gridPoint = (knownFault = false, knownRestart = false) => {
    deliver();
    /* 这一批里固件进了深度睡眠或触发提前停止（如 wifi-probe / check-failed）：CPU 从此不执行 */
    if (asleep || port.stopped) return;
    /* 模拟器停机：停机前的输出已交给主机，记下报告，运行在这一刻结束 */
    if (knownFault || emu?.faulted()) { fault = parseFaultReport(emu.fault_report(), clock.clockUs); port.stop('fault'); return; }
    trace?.sample(emu);
    /* 模拟器自己睡着时请求复位是唤醒（resume 做软件复位）；其余是固件自己重启（看门狗、崩溃、esp_restart），也是一次启动：之后要重新进 setup()；原因见 esp/boot.mjs */
    if ((knownRestart || emu?.needs_restart()) && !(nativeSleep && port.sleep.nativeRestart())) {
      nativeSleep = false;
      emu.restart();
      clock.baseUs = clock.clockUs;
      clock.epochUs = clock.clockUs;
      clock.epochCycles = emu.cycles();
      clock.perUs = emu.cycles_per_us();
      clearInputs();
      hostlink.reset(); port.sleep.forgetWake(); port.replayInputs(); port.boot.restart('firmware');
    }
    if (cosim?.attached) {
      cosim.drain(clock.clockUs);
      cosim.tick(clock.clockUs);
    }
    if (wifi) {
      const tx = emu?.wifi_tx_drain();
      if (tx?.length) splitWifiFrames(tx, onWifiFrame);
    }
  };
  const hw = {
    nowUs: () => clock.clockUs,
    halted: () => asleep || nativeSleep || lightCoarse() > 0,
    /* 观测不截断批次：运行循环只按输入阶段的定时器定这一步的终点，观测由 step 在每批之后补读（McuPort.observeBefore） */
    observeAcross: true,
    input: (pin, level) => emu?.gpio_set_input(Number(pin.slice(4)), Boolean(level)),
    /* 设备给的电压（伏）：C3/C5/C6/H2/P4/S3 写到模拟器焊盘上，经典 ESP32 无 SAR ADC 模型，由替身 A 帧从 port.analogs 读取。 */
    analog: (pin, volts) => {
      port.adc.wired(pin);
      if (chip !== 'esp32') cosim?.driveAnalog(Number(pin.slice(4)), volts);
    },
    boot() {
      clock.baseUs = clock.clockUs;
      clock.epochUs = clock.clockUs;
      clock.epochCycles = 0;
      ran = 0;
      pending = '';
      emu = makeEmulator(flash);
      cosim?.bind(emu);
      clock.perUs = emu.cycles_per_us();
      clock.hasEmulatedUs = typeof emu.emulated_us === 'function';
      clearInputs();
      applyWifi();
    },
    /* 整机断电：Flash 留作下次上电（世界层经 transitionPower 已先交出攒下的输出，直接 powerOff 的调用方在这里补交） */
    halt() { deliver(); flash = emu.flash_state(); emu.free(); emu = null; cosim?.bind(null); asleep = false; nativeSleep = false; port.sleep.powerLost(); hostlink.reset({ releaseRmtPins: false }); hostlink.releaseHolds(); },
    /* 世界层应用整机断电（设备门控、引脚释放、power 事件）之前，先把这一批里固件已经做了的事交给主机：设备在断电之前看到它们 */
    transitionPower(on, apply) { if (!on && emu) deliver(); apply(); },
    idleTo: (us) => { clock.clockUs = Math.max(clock.clockUs, us); },
    console: (bytes) => emu?.uart_input(new Uint8Array(bytes)),
    /* 只有输入阶段的定时器收紧这一步（观测在批后补读） */
    retarget: (us, phase) => { if (phase === PHASE.input) stopUs = Math.min(stopUs, us); },
    step(targetUs) {
      stopUs = targetUs;
      /* 睡着时 CPU 不执行：越过的观测按各自时刻补读，时钟直接走到这一步的终点（运行循环已把终点放在下一个输入定时器或运行终点） */
      if (asleep) { port.observeBefore(targetUs); clock.clockUs = Math.max(clock.clockUs, targetUs); return; }
      /* 模拟器自己睡着（深睡、浅睡的快进窗口里）：一步可能跨很长的睡眠（运行循环不切片），唤醒或离开窗口之后交还运行循环，醒着的部分照常按时间片推进 */
      const sleeping = nativeSleep || lightCoarse() > 0;
      let zeroCosimPumps = 0;
      while (clock.clockUs < stopUs && emu && !asleep && !port.stopped && !(sleeping && !nativeSleep && lightCoarse() === 0)) {
        const before = emu.cycles();
        const curPerUs = emu.cycles_per_us();
        if (curPerUs !== clock.perUs) {
          clock.epochUs = clock.clockUs;
          clock.epochCycles = before;
          clock.perUs = curPerUs;
        }
        /* 只请求截止前能完成的整周期，且不越过下一个网格点（模拟器自己睡着时是 SLEEP_BATCH 的网格，也落在 BATCH 网格上；浅睡另不越过快进窗口的终点）。定时器落在两个 CPU 周期之间时，先交还调度器；
         * ran 保留原相位，下次仍从同一个周期基准、同一个网格继续。 */
        const remaining = Math.floor((stopUs - clock.epochUs) * clock.perUs) - (before - clock.epochCycles);
        const coarse = lightCoarse(before);
        const grid = nativeSleep || coarse > 0 ? SLEEP_BATCH : BATCH;
        const batch = Math.min(grid - (ran % grid), remaining, coarse > 0 ? coarse : Infinity);
        if (batch <= 0) { clock.clockUs = stopUs; break; }
        const out = emu.run_until(batch);
        const cosimActive = Boolean(cosim?.attached);
        const awaiting = cosimActive && Boolean(emu.cosim_awaiting_device?.());
        const delta = advanced(emu, before, batch, chip, clock.clockUs, stopUs, awaiting && zeroCosimPumps < 64);
        const after = before + delta;
        ran += delta;
        advanceClock(emu, clock, after, delta);
        if (out) pending += out;
        if (awaiting) {
          zeroCosimPumps = delta === 0 ? zeroCosimPumps + 1 : 0;
          emu.cosim_service?.();
          cosim.drain(clock.clockUs);
        } else if (cosimActive) {
          zeroCosimPumps = 0;
        }
        /* 这一批越过的观测按各自时刻补读：它们看到的是网格点交付之前的世界（与截在那一刻时相同） */
        port.observeBefore(clock.clockUs);
        if (port.stopped) break;
        if (ran % BATCH === 0) gridPoint(false, false);
        else {
          const f = emu.faulted();
          if (f) gridPoint(true, false);
          else if (emu.needs_restart()) gridPoint(false, true);
        }
      }
    },
  };
  const bootCaps = CAP_DIRECT_GPIO_INPUT | (clockProfile === 'fast-80' && FAST_CLOCK_80_CHIPS.has(chip) ? CAP_FAST_CLOCK_80MHZ : 0);
  const { port, hostlink } = createEspPort({ engine: 'esp-emu', chip, aliases, seed, hw, bootCaps, write: (b) => emu?.uart_input(new Uint8Array(b)), onConsole: emit });
  cosim = createEspCosim({ chip, version: RELEASE.version, port });
  port.sleep = new DeepSleep({
    port, hostlink, nativeWake: ESPEMU_NATIVE_WAKE[chip], nativeLightWake: ESPEMU_NATIVE_LIGHT_WAKE[chip], lightGap: LIGHT_SLEEP_GAP[chip],
    /* 入睡时刻是发出睡眠请求的那一批的网格点（只由固件的周期数决定）：clockUs 在 hostlink.feed 之前已推进到这一刻 */
    halt: (native) => { if (native) nativeSleep = true; else asleep = true; },
    /* 唤醒 = 复位：软件复位保留 Flash（NVS、文件系统照旧），主 RAM 由启动过程重建（原生睡眠时 RTC 内存与复位原因由模拟器保留）；外部输入重新交给固件。网格从唤醒这一刻重新起算 */
    resume: () => {
      clock.baseUs = clock.clockUs;
      clock.epochUs = clock.clockUs;
      clock.epochCycles = 0;
      ran = 0;
      pending = '';
      asleep = false;
      nativeSleep = false;
      emu.restart();
      clock.perUs = emu.cycles_per_us();
      clearInputs();
      hostlink.reset();
      port.replayInputs();
    },
  });
  /* Wi-Fi 帧由模拟器自己的射频模型收发，不经固件替身 */
  port.capVia.wifi = 'esp-emu-radio';
  port.wifiLink = (config, onFrame) => {
    wifi = { config, onFrame }; softApCredentials();
    return (frame) => emu?.wifi_rx_push(new Uint8Array(frame));
  };
  /* 虚拟手机（wifi-client）挂上：内建客户端加入固件热点用它的口令（上电时交给模拟器） */
  port.softAp.onAttach = (config) => { clientConfig = config; softApCredentials(); };
  /* flush：运行结束（终点、提前停止）时把最后一个网格点之后攒下的输出交给主机，结束时的发布、断言与结果在它之后；
   * 运行结束释放模拟器后时钟停在最后的仿真时刻：结束时的最终发布、结束时断言与探针都在这一刻之后发生，不能退回 0。
   * fault()：模拟器停机的故障（结果的 fault），没有为 null */
  return {
    port,
    flush: () => { if (emu) deliver(); },
    free: () => { if (emu) { emu.free(); emu = null; cosim?.bind(null); asleep = false; nativeSleep = false; } },
    fault: () => fault,
  };
}

/* 接电路：固件带替身，事实走行协议，时钟仍是 esp-emu 的指令周期与动态频率 */
export async function runEspEmuPort({ ctx, chip, flashImage, elfFile, durationMs, onSerial, signal, attach, realtime, aliases, cpu, seed, clockProfile = 'native', simtime = NO_SIMTIME }) {
  const [{ makeEmulator, appElfLoaded }, trace] = await Promise.all([
    loadEmulator(ctx, chip, flashImage, elfFile),
    cpuTraceFor(cpu, elfFile, BATCH),
  ]);
  let serial = '';
  const { port, flush, free, fault } = createEmuPort({ makeEmulator, chip, aliases, seed, trace, clockProfile, emit: (s) => { serial += s; onSerial?.(s); } });
  const world = attach(port);
  port.powerOn();
  const stopClock = simtime(() => port.nowUs() / 1000);
  try {
    await runPort({ port, durationUs: durationMs * 1000, signal, realtime, before: () => world.pump(), step: (us) => port.hw.step(us) });
    flush();
    free();
    let finalFault = fault();
    if (finalFault && !appElfLoaded && elfFile) {
      finalFault = enrichFaultReport(finalFault, await elfFunctionsFromFile(elfFile).catch(() => []));
    }
    return { serial, pins: port.timeline, simulatedMs: Math.round(port.nowUs() / 1000), ...(finalFault ? { fault: finalFault } : {}), ...(trace ? { cpu: trace.report() } : {}) };
  } finally { stopClock(); free(); }
}

/* 无头运行：没有电路定时器限制批大小，每批 run_until 最多 HEADLESS_BATCH 周期、不越过时长终点；时间按 cycles() 增量与动态频率（cycles_per_us() / emulated_us()）推进，
 * restart() 时保留虚拟时钟基准。模拟器停机时运行在那一刻结束：stoppedBy 'fault'，fault 是 fault_report() 的事实（若带 elfFile 则按 ELF 函数表补齐回溯函数名）。
 * 没有墙钟上限：虚拟时间在走就一直跑到时长；STALL_MS 没走才是卡死（例如反复请求重启而周期不动），以 SIM_TIMEOUT 失败并带已收到的串口。
 * 循环每 YIELD_MS 让出一次事件循环：不让出时整个运行期间定时器（simtime 进度）与 signal 的 abort 都送不进来 */
export async function runEspEmu({ ctx, chip, flashImage, elfFile, durationMs, onSerial, signal, cpu, simtime = NO_SIMTIME }) {
  const [{ makeEmulator }, trace] = await Promise.all([
    loadEmulator(ctx, chip, flashImage),
    cpuTraceFor(cpu, elfFile, HEADLESS_BATCH),
  ]);
  const emu = makeEmulator();
  let stopClock = () => {};
  try {
    const deadlineUs = durationMs * 1000;
    const clock = { baseUs: 0, epochUs: 0, epochCycles: 0, clockUs: 0, perUs: emu.cycles_per_us(), hasEmulatedUs: typeof emu.emulated_us === 'function' };
    let serial = ''; const pins = []; const prev = [0, 0]; let stoppedBy; let fault = null;
    const nowMs = () => clock.clockUs / 1000;
    const wallStart = performance.now();
    const stalled = stallWatch(wallStart);
    stopClock = simtime(nowMs);
    let yieldedAt = wallStart;
    let clockCheck = 0;
    while (clock.clockUs < deadlineUs && !signal?.aborted) {
      if ((clockCheck++ & 15) === 0) {
        const nowWall = performance.now();
        if (nowWall - yieldedAt > YIELD_MS) { await tickOver(); yieldedAt = performance.now(); }
        if (stalled(nowMs(), nowWall)) throw stallError('esp-emu', { serial, simulatedMs: Math.round(nowMs()) });
      }
      const before = emu.cycles();
      const curPerUs = emu.cycles_per_us();
      if (curPerUs !== clock.perUs) { clock.epochUs = clock.clockUs; clock.epochCycles = before; clock.perUs = curPerUs; }
      const remaining = Math.floor((deadlineUs - clock.epochUs) * clock.perUs) - (before - clock.epochCycles);
      const asked = Math.min(HEADLESS_BATCH, remaining);
      if (asked <= 0) { clock.clockUs = deadlineUs; break; }
      const out = emu.run_until(asked);
      const delta = advanced(emu, before, asked, chip, Math.round(clock.clockUs), deadlineUs);
      advanceClock(emu, clock, before + delta, delta);
      if (out) { serial += out; onSerial?.(out); }
      if (emu.faulted()) { fault = parseFaultReport(emu.fault_report(), clock.clockUs); stoppedBy = 'fault'; break; }
      trace?.sample(emu);
      if (emu.needs_restart()) {
        emu.restart();
        clock.baseUs = clock.clockUs;
        clock.epochUs = clock.clockUs;
        clock.epochCycles = emu.cycles();
        clock.perUs = emu.cycles_per_us();
      }
      trackGpio(emu.gpio_state(), prev, nowMs(), pins);
      if (pins.length > 100_000) { stoppedBy = 'pin-limit'; break; }
    }
    if (fault && elfFile) fault = enrichFaultReport(fault, await elfFunctionsFromFile(elfFile).catch(() => []));
    return { serial, pins, simulatedMs: Math.round(nowMs()), ...(stoppedBy ? { stoppedBy } : {}), ...(fault ? { fault } : {}), ...(trace ? { cpu: trace.report() } : {}) };
  } finally { stopClock(); emu.free(); }
}
