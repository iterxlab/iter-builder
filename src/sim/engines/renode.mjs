/**
 * [INPUT]: 依赖 Renode 官方便携发行包（MIT，1.17.0，按宿主固定 sha256，运行时下载），store/download、store/extract、store/hosts，core/config、core/errors、core/fsx、core/proc，./renode/stm32 的 STM32_SERIES。
 * [OUTPUT]: 对外提供 RENODE_PROFILES（全部档案清单）、renodeProfile(board) → profile|null、renodePackageFor(host?) → pkg|null、ensureRenode(ctx) → {dir, exe}、
 *           renodePath(p) → '@...'（正斜杠 + 转义空白/分隔符，兼容 Windows 含空格路径）、
 *           uartsOf(root, rel) → string[]（递归解析平台描述及 using 引用的 UART 外设）、renodeScript({repl, init?, elf, uarts?, work, durationMs?, gdb?}) → .resc 脚本文本、
 *           runRenode({ctx, profile, elf, durationMs, onSerial, signal, gdb}) → {serial, simulatedMs, uarts}（Renode 非零退出、脚本报错或超时都抛错并带完整输出，不把空串口当成功）、SCRIPT_ERROR。
 * [POS]: sim/engines 的 ARM 引擎；按板卡档案加载 Renode 1.17.0 自带平台描述或生成描述，把描述里（含 using 引用）的全部 UART 挂到文件，按虚拟仿真时间 RunFor。
 *        STM32F4 / STM32F1 档案带 series，由 renode/session 走 C# 桥接 + McuPort 完整外设世界与同步虚拟时间协议；
 *        其余档案走无头 RunFor 路径（无 McuPort 桥接，运行中读不到仿真时刻，不发 simtime）：含生成描述（SAMD21、SAM3X8E、Wio SAMD51）与 Renode 1.17.0 实测存在的自带 .repl
 *        （UNO R4 / RA4M1 系列、nRF52840、STM32 非桥接扩展系列 F072/F0/G0/F7/H7/L0）；未收录或无已核实平台描述的 ARM 板诚实返回 null。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dirs } from '../../core/config.mjs';
import { fail, EXIT } from '../../core/errors.mjs';
import { exists, renameRetry, rmrf, stagingPath, withLock, writeJsonAtomic } from '../../core/fsx.mjs';
import { run } from '../../core/proc.mjs';
import { toolDetails, toolReason, withFirstError } from '../../core/tool-output.mjs';
import { download } from '../../store/download.mjs';
import { extractArchive } from '../../store/extract.mjs';
import { hostId } from '../../store/hosts.mjs';
import { STM32_SERIES } from './renode/stm32.mjs';

const VERSION = '1.17.0';
const REL = `https://github.com/renode/renode/releases/download/v${VERSION}`;
const pkg = (file, sha, size) => ({ url: `${REL}/${file}`, checksum: `SHA-256:${sha}`, size, fileName: file });
const PACKAGES = {
  'linux-x64': pkg('renode-1.17.0.linux-portable.tar.gz', '4ba7c68b59e2447f188ef4b4b112fcccd2802582c460beedceb63b84e5605a5f', 63459129),
  'linux-arm64': pkg('renode-1.17.0.linux-arm64-portable.tar.gz', 'e9051578411441bfb47b77de0381cfba3badce03663367fab561472fd7807f1f', 61595258),
  'darwin-arm64': pkg('renode-1.17.0.osx-arm64-portable.dmg', '63b1fb691207f503cea937e4ec8fad3e068a517d0abac3c24c0206c62f6c4d12', 75720019),
  'win32-x64': pkg('renode-1.17.0.windows-portable.zip', '18bcf145422039e8702c3e5f9864c7787561bfd5deb7a3ee6e168ecf19e2b9db', 106735414),
};
/* Windows ARM64 经 WoW64/Prism 直接运行 win32-x64 便携包；上游 1.17.0 无 darwin-x64 便携包，Intel Mac 诚实报不支持 */
const HOST_ALIASES = { 'win32-arm64': 'win32-x64' };

export function renodePackageFor(host = hostId()) {
  return PACKAGES[host] ?? PACKAGES[HOST_ALIASES[host]] ?? null;
}

/* ------------------------------------------------------------------ *
 *  生成的平台描述：地址是芯片内存映射，外设模型是 Renode 的公开类；来源记录见 docs/CLEANROOM.md
 * ------------------------------------------------------------------ */
const SAM3X8E_REPL = `cpu: CPU.CortexM @ sysbus
    cpuType: "cortex-m3"
    nvic: nvic

nvic: IRQControllers.NVIC @ sysbus 0xE000E000
    systickFrequency: 84000000
    -> cpu@0

flash: Memory.MappedMemory @ sysbus 0x00080000
    size: 0x00080000

sram: Memory.MappedMemory @ sysbus 0x20070000
    size: 0x00018000

sram_bb: Miscellaneous.BitBanding @ sysbus <0x22000000, 0x23FFFFFF>
    peripheralBase: 0x20000000

peripherals_low: Memory.MappedMemory @ sysbus 0x40000000
    size: 0x000E0000

system_before_uart: Memory.MappedMemory @ sysbus 0x400E0000
    size: 0x00000800

uart: UART.SAM_USART @ sysbus 0x400E0800
    uartOnlyMode: true
    enablePdc: true
    -> nvic@8

efc0: Miscellaneous.SAM4S_EEFC @ sysbus 0x400E0A00
    underlyingMemory: flash
    -> nvic@6

system_after_uart: Memory.MappedMemory @ sysbus 0x400E0C00
    size: 0x00001000

peripherals_high: Memory.MappedMemory @ sysbus 0x400E1C00
    size: 0x0001E400

peripheral_bb: Miscellaneous.BitBanding @ sysbus <0x42000000, 0x43FFFFFF>
    peripheralBase: 0x40000000
`;

/* SAMD21：stock 模型只有 SERCOM0/1/3，补 SERCOM2/4/5（MKR 的 Serial1 在 SERCOM5，XIAO 在 SERCOM4），IRQ = 9 + 序号 */
const SAMD21_REPL = ['using "platforms/cpus/atsamd21j17d-aft.repl"', '',
  ...[[2, '0x42001000'], [4, '0x42001800'], [5, '0x42001C00']].map(([n, a]) => `sercom${n}: UART.SAMD5_UART @ sysbus ${a}\n    -> nvic0@${9 + n}\n`)].join('\n');

/* Wio Terminal：在 stock SAMD51 之上用 Python 外设冒充时钟就绪位与 GCLK 寄存器，补 SERCOM2/4 与 GPIO */
const PY = { one: 'if request.IsRead:\n    request.Value = 1\n', three: 'if request.IsRead:\n    request.Value = 3\n',
  reg: 'if request.IsInit:\n    value = 0\nelif request.IsWrite:\n    value = request.Value\nelif request.IsRead:\n    request.Value = value\n' };
const WIO_STUBS = [['osc32k_status', '0x4000140C', 'one'], ['dpll1_status', '0x40001054', 'three'], ['dac_gclk', '0x40001D28', 'reg'],
  ['sercom4_gclk', '0x40001CE0', 'reg'], ['sercom_slow_gclk', '0x40001CDC', 'reg'], ['sercom4_slow_gclk', '0x40001C8C', 'reg']];

async function renderWio(work) {
  await Promise.all(Object.entries(PY).map(([k, v]) => fs.writeFile(path.join(work, `${k}.py`), v)));
  const stubs = WIO_STUBS.map(([n, a, f]) => `${n}: Python.PythonPeripheral @ sysbus ${a}\n    size: 0x4\n    initable: true\n    filename: "${path.join(work, `${f}.py`).replace(/\\/g, '/')}"\n`);
  return ['using "platforms/cpus/atsamd51g19a.repl"', '', ...stubs,
    'sercom4: UART.SAMD5_UART @ sysbus 0x43000000\n    -> nvic@62\n', 'sercom2: UART.SAMD5_UART @ sysbus 0x41012000\n    -> nvic@54\n',
    'gpio_a: GPIOPort.SAMD21_GPIO @ sysbus 0x41008000\n', 'gpio_b: GPIOPort.SAMD21_GPIO @ sysbus 0x41008080\n'].join('\n');
}

/* ------------------------------------------------------------------ *
 *  板卡档案：只映射 Renode 1.17.0 便携包已核实存在的真实 .repl 或已核对芯片手册的生成描述；
 *  series = 走 renode/session 的 STM32 C# 桥接路径（McuPort + 完整外设世界）；
 *  repl = Renode 自带描述；render = 生成描述（写进本次工作目录）；init = 加载 ELF 前的寄存器预置
 * ------------------------------------------------------------------ */
const fqbnBase = (b) => `${b.id.vendor}:${b.id.arch}:${b.id.board}`;
const prop = (b, key) => b.props.resolve(key);
const boardHints = (b, keys) => [b.id.board, ...keys.map((k) => prop(b, k))].filter(Boolean).join(' ');

/* nRF52840：Renode 1.17.0 自带 platforms/cpus/nrf52840.repl（含 uart0 @ 0x40002000、uart1 @ 0x40028000）；
 * 覆盖 Arduino Nano 33 BLE、Seeed XIAO nRF52840（mbed/nrf52 双核心）、Adafruit Feather/ItsyBitsy/PCA10056、RAK4631 与 Nordic/Zephyr nRF52840；
 * 明确排除同属 mbed_nano 的 Nano RP2040 Connect 与同属 nrf52/nRF5 的 nRF52832 等非 52840 芯片。 */
const NRF52840_FQBNS = new Set([
  'arduino:mbed_nano:nano33ble',
  'arduino:mbed:nano33ble',
  'rakwireless:nrf52:WisCoreRAK4631Board',
]);
const NRF52_ARCHES = new Set(['nrf52', 'nrf5']);
const NRF52840_EXPLICIT_ARCHES = new Set(['mbed', 'mbed_nano', 'zephyr']);
const NRF52840_HINT_KEYS = ['build.mcu', 'build.chip', 'build.board', 'build.variant', 'build.extra_flags'];

function matchNrf52840(b) {
  if (NRF52840_FQBNS.has(fqbnBase(b))) return true;
  const arch = String(b.id.arch ?? '').toLowerCase();
  const hints = boardHints(b, NRF52840_HINT_KEYS);
  if (NRF52_ARCHES.has(arch)) return /(?<!\d)52840(?!\d)|\bpca10056\b/i.test(hints);
  if (NRF52840_EXPLICIT_ARCHES.has(arch)) return /nrf52840|\bpca10056\b/i.test(hints);
  return false;
}

const RA4M1_HINT_KEYS = ['build.mcu', 'build.board', 'build.variant', 'build.product_line'];
function matchRa4m1(b) {
  const arch = String(b.id.arch ?? '').toLowerCase();
  if (arch === 'renesas_uno') return true;
  if (arch === 'renesas') return /(?:^|[^a-z0-9])(?:r7f)?(?:ra4m1|a4m1)/i.test(boardHints(b, RA4M1_HINT_KEYS));
  return false;
}

/* STM32 非桥接扩展系列（排在带 series 的 stm32f4 / stm32f103 桥接档案之后，绝不覆盖 F1/F4）：
 * 仅映射 Renode 1.17.0 便携包 platforms/cpus/ 已核实存在的真实 .repl；无 C# 桥，只走无头 RunFor 捕获 UART。 */
const stm32Series = (b) => prop(b, 'build.series') || prop(b, 'build.product_line');
const isStm32F072 = (b) => /f072/i.test([
  b.id.board, b.menus?.pnum, prop(b, 'build.series'), prop(b, 'build.product_line'), prop(b, 'build.board'),
].filter(Boolean).join(' '));

const STM32_HEADLESS_PROFILES = [
  {
    id: 'stm32f072', seriesPrefix: /^STM32F0/i, extraMatch: isStm32F072,
    repl: 'platforms/cpus/stm32f072.repl',
    note: 'headless RunFor (no device bridge); UARTs in stock stm32f072.repl are captured, USB and external circuits are not modelled',
  },
  {
    id: 'stm32f0', seriesPrefix: /^STM32F0/i,
    repl: 'platforms/cpus/stm32f0.repl',
    note: 'headless RunFor (no device bridge); UARTs in stock stm32f0.repl are captured, clock/peripherals follow stock Renode F0 model',
  },
  {
    id: 'stm32g0', seriesPrefix: /^STM32G0/i,
    repl: 'platforms/cpus/stm32g0.repl',
    note: 'headless RunFor (no device bridge); UARTs in stock stm32g0.repl are captured, external circuits are not modelled',
  },
  {
    id: 'stm32f7', seriesPrefix: /^STM32F7/i,
    repl: 'platforms/cpus/stm32f746.repl',
    note: 'headless RunFor (no device bridge); mapped to stock stm32f746.repl, UARTs are captured, external circuits are not modelled',
  },
  {
    id: 'stm32h7', seriesPrefix: /^STM32H7/i,
    repl: 'platforms/cpus/stm32h7.repl',
    note: 'headless RunFor (no device bridge); mapped to stock single-core stm32h7.repl, UARTs are captured, dual-core M4 and external circuits are not modelled',
  },
  {
    id: 'stm32l0', seriesPrefix: /^STM32L0/i,
    repl: 'platforms/cpus/stm32l072.repl',
    note: 'headless RunFor (no device bridge); mapped to stock stm32l072.repl, UARTs are captured, low-power sleep and external circuits are not modelled',
  },
].map(({ seriesPrefix, extraMatch, ...spec }) => ({
  ...spec,
  match: (b) => b.id.arch === 'stm32' && seriesPrefix.test(stm32Series(b)) && (!extraMatch || extraMatch(b)),
}));

const PROFILES = [
  /* STM32 F4 / F1 桥接档案必须排在最前，确保走 renode/session 的 McuPort 完整外设路径 */
  { id: 'stm32f4', series: STM32_SERIES.f4, match: (b) => b.id.arch === 'stm32' && /^STM32F4/.test(prop(b, 'build.series')) },
  { id: 'stm32f103', series: STM32_SERIES.f1, match: (b) => b.id.arch === 'stm32' && /^STM32F1/.test(prop(b, 'build.series')) },
  { id: 'samd21', render: async () => SAMD21_REPL, match: (b) => b.id.arch === 'samd' && prop(b, 'build.mcu') === 'cortex-m0plus',
    note: 'native-USB Serial is not modelled; Serial1 (SERCOM UART) is captured' },
  { id: 'ra4m1-wifi', repl: 'platforms/boards/arduino_uno_r4_minima.repl', match: (b) => fqbnBase(b) === 'arduino:renesas_uno:unor4wifi' },
  { id: 'ra4m1', repl: 'platforms/boards/arduino_uno_r4_minima.repl', match: matchRa4m1,
    note: 'headless RunFor (no device bridge); mapped to stock arduino_uno_r4_minima.repl, SCI UARTs are captured, native-USB and external circuits are not modelled' },
  { id: 'sam3x8e', render: async () => SAM3X8E_REPL, init: ['sysbus WriteDoubleWord 0x400e0668 0x0001004b', 'sysbus WriteDoubleWord 0x400ac804 0x00004000'],
    match: (b) => b.id.arch === 'sam' && prop(b, 'build.mcu') === 'cortex-m3' },
  { id: 'samd51-wio', render: renderWio, match: (b) => fqbnBase(b) === 'Seeeduino:samd:seeed_wio_terminal',
    note: 'Serial1 (SERCOM2) is captured; clock tree is stubbed, so delay() timing is approximate' },
  { id: 'nrf52840', repl: 'platforms/cpus/nrf52840.repl', match: matchNrf52840,
    note: 'headless RunFor (no device bridge); captures uart0/uart1 (Serial1) only — native-USB Serial, BLE radio/SoftDevice and Mbed USB boot waits are not modelled' },
  ...STM32_HEADLESS_PROFILES,
];

export const RENODE_PROFILES = PROFILES;

export function renodeProfile(board) {
  if (!board?.id || !board?.props) return null;
  return PROFILES.find((p) => p.match(board)) ?? null;
}

/* dmg 只能在 macOS 用 hdiutil 挂载；取 Renode.app/Contents/MacOS 作为运行根 */
async function extractDmg(archive, dest) {
  const mnt = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-renode-'));
  const r = await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mnt, archive], { timeoutMs: 120_000 });
  if (r.code !== 0) throw fail('EXTRACT_FAILED', `hdiutil attach failed: ${r.stderr.trim()}`, { exit: EXIT.ENV });
  try {
    await rmrf(dest); await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.cp(path.join(mnt, 'Renode.app', 'Contents', 'MacOS'), dest, { recursive: true, verbatimSymlinks: true });
  } finally { await run('hdiutil', ['detach', mnt], { timeoutMs: 60_000 }); await rmrf(mnt); }
}

export async function ensureRenode(ctx) {
  const host = hostId();
  const item = renodePackageFor(host);
  if (!item) throw fail('HOST_UNSUPPORTED', `Renode ${VERSION} has no portable build for ${host}`, { exit: EXIT.ENV, details: { hosts: [...Object.keys(PACKAGES), ...Object.keys(HOST_ALIASES)] } });
  const dir = path.join(dirs(ctx.env).packages, 'renode', 'tools', 'renode', VERSION);
  const exe = path.join(dir, process.platform === 'win32' ? 'renode.exe' : 'renode');
  if (await exists(exe)) return { dir, exe };
  await withLock(`${dir}.lock`, async () => {
    if (await exists(exe)) return;
    const archive = await download(item, ctx);
    ctx.log.step(`install Renode ${VERSION}`);
    const staging = stagingPath(dir);
    if (archive.endsWith('.dmg')) await extractDmg(archive, staging); else await extractArchive(archive, staging, { signal: ctx.signal });
    await rmrf(dir); await renameRetry(staging, dir);
    await writeJsonAtomic(path.join(dir, 'iterb.json'), { kind: 'tool', name: 'renode', version: VERSION, checksum: item.checksum });
  }, { signal: ctx.signal, log: ctx.log });
  return { dir, exe };
}

async function resolveReplPath(root, rel, fromFile = null) {
  if (path.isAbsolute(rel)) return rel;
  const fromRoot = path.join(root, rel.replace(/^\.\//, ''));
  if (await exists(fromRoot)) return fromRoot;
  if (fromFile) {
    const fromDir = path.resolve(path.dirname(fromFile), rel);
    if (await exists(fromDir)) return fromDir;
  }
  return fromRoot;
}

/** 平台描述里的 UART 外设（递归跟随 using 引用；rel 可为绝对路径、相对 Renode 根目录或相对当前 .repl 所在目录）。 */
export async function uartsOf(root, rel, seen = new Set(), fromFile = null) {
  const file = await resolveReplPath(root, rel, fromFile);
  const key = path.normalize(file);
  if (seen.has(key)) return [];
  seen.add(key);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  const own = [...text.matchAll(/^([A-Za-z0-9_]+):\s*[A-Za-z0-9_.]*(UART|Uart|USART|SCI)/gm)].map((m) => m[1]);
  const includes = [...text.matchAll(/^using\s+"([^"]+)"/gm)].map((m) => m[1]);
  const nested = (await Promise.all(includes.map((inc) => uartsOf(root, inc, seen, file)))).flat();
  return [...new Set([...nested, ...own])];
}

/** Renode monitor `@path` 字面量：统一正斜杠并反斜杠转义空白与分隔符（防止 Windows 含空格路径被词法器截断）。 */
export const renodePath = (p) => `@${String(p).replace(/\\/g, '/').replace(/([ \t;#])/g, '\\$1')}`;
const at = renodePath;

/** 生成无头 Renode 运行脚本（.resc）；供 runRenode 与离线单测共用。 */
export function renodeScript({ repl, init = [], elf, uarts = [], work, durationMs = 2000, gdb }) {
  return [
    'mach create "iterb"',
    `machine LoadPlatformDescription ${at(repl)}`,
    ...init,
    `sysbus LoadELF ${at(elf)}`,
    ...uarts.map((u) => `sysbus.${u} CreateFileBackend ${at(path.join(work, `${u}.txt`))} true`),
    /* --gdb：Renode 的 GDB 服务器 + 持续运行，直到 signal 结束进程；否则按仿真时长跑完退出 */
    ...(gdb ? [`machine StartGdbServer ${gdb}`, 'start'] : [`emulation RunFor "${(durationMs / 1000).toFixed(3)}"`, 'quit']),
    '',
  ].join('\n');
}

/* 平台描述或脚本出错时 Renode 把错误打到控制台，不一定带非零退出码 */
export const SCRIPT_ERROR = /There was an error executing command/;

export async function runRenode({ ctx, profile, elf, durationMs, onSerial, signal, gdb }) {
  const { dir, exe } = await ensureRenode(ctx);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-renode-run-'));
  try {
    let repl = profile.repl;
    if (profile.render) { repl = path.join(work, `${profile.id}.repl`); await fs.writeFile(repl, await profile.render(work)); }
    const uarts = await uartsOf(dir, repl);
    let elfPath = elf;
    if (elf) {
      try {
        const stagedElf = path.join(work, 'firmware.elf');
        await fs.copyFile(elf, stagedElf);
        elfPath = stagedElf;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    const script = path.join(work, 'run.resc');
    const config = path.join(work, 'renode.config');
    await fs.writeFile(script, renodeScript({ repl, init: profile.init, elf: elfPath, uarts, work, durationMs, gdb }));
    /* --port -1 关掉默认 1234 telnet 端口，--config 隔离每实例配置文件，避免 Windows 并发启动 Renode 时共享 config 锁冲突（0xE0434352） */
    ctx.log.verbose(`${exe} --disable-gui --plain --port -1 --config "${config}" -e "include ${at(script)}"`);
    const r = await run(exe, ['--disable-gui', '--plain', '--port', '-1', '--config', config, '-e', `include ${at(script)}`], { cwd: dir, signal, timeoutMs: gdb ? undefined : 60_000 + durationMs * 120 });
    const failed = r.timedOut || (r.code !== 0 && !signal?.aborted);
    if (failed || SCRIPT_ERROR.test(r.stdout)) {
      const details = toolDetails(`${exe} -e "include ${at(script)}"`, r);
      throw fail(r.timedOut ? 'SIM_TIMEOUT' : 'SIM_FAILED', withFirstError(`Renode ${failed ? `did not finish (${toolReason(r, exe)})` : 'could not run the platform script'}`, details), { exit: EXIT.ENV, details });
    }
    const texts = await Promise.all(uarts.map((u) => fs.readFile(path.join(work, `${u}.txt`), 'latin1').catch(() => '')));
    let serial = ''; const active = [];
    for (let i = 0; i < uarts.length; i++) {
      const text = texts[i];
      if (text) { serial += text; active.push(uarts[i]); onSerial?.(text); }
    }
    return { serial, simulatedMs: durationMs, uarts: active };
  } finally { await rmrf(work); }
}
