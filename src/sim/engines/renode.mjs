/**
 * [INPUT]: 依赖 Renode 官方便携发行包（MIT，1.17.0，按宿主固定 sha256，运行时下载），store/download、store/extract，core/proc。
 * [OUTPUT]: 对外提供 renodeProfile(board) → profile|null、runRenode({ctx, profile, elf, durationMs, onSerial}) → {serial, simulatedMs, uarts}。
 * [POS]: sim/engines 的 ARM 引擎；按板卡档案加载 Renode 自带平台描述，把描述里（含 using 引用）的全部 UART 挂到文件，
 *        按仿真时间 RunFor；档案含 Renode 自带描述与自写的生成描述（SAM3X8E、Wio SAMD51），
 *        只启用实测能跑到 Arduino 主循环的组合，其它 ARM 板诚实返回不支持。STM32 档案带 series，由 renode/session 走桥接运行，这里只负责 Renode 本体。
 *        这条无头路径是一次 RunFor 子进程，运行中读不到仿真时刻，不发 simtime（STM32 的桥接路径发）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dirs } from '../../core/config.mjs';
import { fail, EXIT } from '../../core/errors.mjs';
import { exists, renameRetry, rmrf, stagingPath, withLock, writeJsonAtomic } from '../../core/fsx.mjs';
import { run } from '../../core/proc.mjs';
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
  for (const [k, v] of Object.entries(PY)) await fs.writeFile(path.join(work, `${k}.py`), v);
  const stubs = WIO_STUBS.map(([n, a, f]) => `${n}: Python.PythonPeripheral @ sysbus ${a}\n    size: 0x4\n    initable: true\n    filename: "${path.join(work, `${f}.py`).replace(/\\/g, '/')}"\n`);
  return ['using "platforms/cpus/atsamd51g19a.repl"', '', ...stubs,
    'sercom4: UART.SAMD5_UART @ sysbus 0x43000000\n    -> nvic@62\n', 'sercom2: UART.SAMD5_UART @ sysbus 0x41012000\n    -> nvic@54\n',
    'gpio_a: GPIOPort.SAMD21_GPIO @ sysbus 0x41008000\n', 'gpio_b: GPIOPort.SAMD21_GPIO @ sysbus 0x41008080\n'].join('\n');
}

/* ------------------------------------------------------------------ *
 *  板卡档案：只收录实测 Arduino 固件能在该平台描述上跑到主循环、串口有输出的组合
 *  repl = Renode 自带描述；render = 生成描述（写进本次工作目录）；init = 加载 ELF 前的寄存器预置
 * ------------------------------------------------------------------ */
const fqbnBase = (b) => `${b.id.vendor}:${b.id.arch}:${b.id.board}`;
const PROFILES = [
  { id: 'stm32f4', series: STM32_SERIES.f4, match: (b) => b.id.arch === 'stm32' && /^STM32F4/.test(b.props.resolve('build.series')) },
  { id: 'stm32f103', series: STM32_SERIES.f1, match: (b) => b.id.arch === 'stm32' && /^STM32F1/.test(b.props.resolve('build.series')) },
  { id: 'samd21', render: async () => SAMD21_REPL, match: (b) => b.id.arch === 'samd' && b.props.resolve('build.mcu') === 'cortex-m0plus',
    note: 'native-USB Serial is not modelled; Serial1 (SERCOM UART) is captured' },
  { id: 'ra4m1-wifi', repl: 'platforms/boards/arduino_uno_r4_minima.repl', match: (b) => fqbnBase(b) === 'arduino:renesas_uno:unor4wifi' },
  { id: 'sam3x8e', render: async () => SAM3X8E_REPL, init: ['sysbus WriteDoubleWord 0x400e0668 0x0001004b', 'sysbus WriteDoubleWord 0x400ac804 0x00004000'],
    match: (b) => b.id.arch === 'sam' && b.props.resolve('build.mcu') === 'cortex-m3' },
  { id: 'samd51-wio', render: renderWio, match: (b) => fqbnBase(b) === 'Seeeduino:samd:seeed_wio_terminal',
    note: 'Serial1 (SERCOM2) is captured; clock tree is stubbed, so delay() timing is approximate' },
];

export function renodeProfile(board) {
  return PROFILES.find((p) => p.match(board)) ?? null;
}

/* dmg 只能在 macOS 用 hdiutil 挂载；取 Renode.app/Contents/MacOS 作为运行根 */
async function extractDmg(archive, dest) {
  const mnt = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-renode-'));
  const r = await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mnt, archive], { timeoutMs: 120_000 });
  if (r.code !== 0) throw fail('EXTRACT_FAILED', `hdiutil attach failed: ${r.stderr.slice(-300)}`, { exit: EXIT.ENV });
  try {
    await rmrf(dest); await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.cp(path.join(mnt, 'Renode.app', 'Contents', 'MacOS'), dest, { recursive: true, verbatimSymlinks: true });
  } finally { await run('hdiutil', ['detach', mnt], { timeoutMs: 60_000 }); await rmrf(mnt); }
}

export async function ensureRenode(ctx) {
  const item = PACKAGES[hostId()];
  if (!item) throw fail('HOST_UNSUPPORTED', `Renode ${VERSION} has no portable build for ${hostId()}`, { exit: EXIT.ENV, details: { hosts: Object.keys(PACKAGES) } });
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
  }, { signal: ctx.signal });
  return { dir, exe };
}

/** 平台描述里的 UART 外设（递归跟随 using 引用；rel 可为绝对路径）。 */
async function uartsOf(root, rel, seen = new Set()) {
  if (seen.has(rel)) return [];
  seen.add(rel);
  const text = await fs.readFile(path.isAbsolute(rel) ? rel : path.join(root, rel), 'utf8').catch(() => '');
  const own = [...text.matchAll(/^([A-Za-z0-9_]+):\s*[A-Za-z0-9_.]*(UART|Uart|USART|SCI)/gm)].map((m) => m[1]);
  const nested = [];
  for (const m of text.matchAll(/^using\s+"([^"]+)"/gm)) nested.push(...(await uartsOf(root, m[1].replace(/^\.\//, ''), seen)));
  return [...new Set([...nested, ...own])];
}

const at = (p) => `@${p.replace(/\\/g, '/')}`;

export async function runRenode({ ctx, profile, elf, durationMs, onSerial, signal, gdb }) {
  const { dir, exe } = await ensureRenode(ctx);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-renode-run-'));
  try {
    let repl = profile.repl;
    if (profile.render) { repl = path.join(work, `${profile.id}.repl`); await fs.writeFile(repl, await profile.render(work)); }
    const uarts = await uartsOf(dir, repl);
    const script = path.join(work, 'run.resc');
    await fs.writeFile(script, [
      'mach create "iterb"', `machine LoadPlatformDescription ${at(repl)}`, ...(profile.init ?? []), `sysbus LoadELF ${at(elf)}`,
      ...uarts.map((u) => `sysbus.${u} CreateFileBackend ${at(path.join(work, `${u}.txt`))} true`),
      /* --gdb：Renode 的 GDB 服务器 + 持续运行，直到 signal 结束进程；否则按仿真时长跑完退出 */
      ...(gdb ? [`machine StartGdbServer ${gdb}`, 'start'] : [`emulation RunFor "${(durationMs / 1000).toFixed(3)}"`, 'quit']), '',
    ].join('\n'));
    ctx.log.verbose(`${exe} --disable-gui --plain -e "include ${at(script)}"`);
    const r = await run(exe, ['--disable-gui', '--plain', '-e', `include ${at(script)}`], { cwd: dir, signal, timeoutMs: gdb ? undefined : 60_000 + durationMs * 120 });
    if (r.timedOut) throw fail('SIM_TIMEOUT', 'Renode did not finish in time', { exit: EXIT.ENV, details: { stderr: r.stderr.slice(-2000) } });
    let serial = ''; const active = [];
    for (const u of uarts) {
      const text = await fs.readFile(path.join(work, `${u}.txt`), 'latin1').catch(() => '');
      if (text) { serial += text; active.push(u); onSerial?.(text); }
    }
    return { serial, simulatedMs: durationMs, uarts: active };
  } finally { await rmrf(work); }
}
