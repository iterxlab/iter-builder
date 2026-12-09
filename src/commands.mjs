/**
 * [INPUT]: 依赖 ./api 的全部能力（build/install/search/boards/upload/ports/monitor/sim/lib/doctor/gc/new）。
 * [OUTPUT]: 对外提供 COMMANDS 注册表（含无需上下文的 runtime-info）与 usage()。
 * [POS]: src 的命令薄壳；每条命令 = 参数规格 + 调用 api + 人读摘要，业务逻辑一行都不在这里。
 *        终端相关的都在这一层：串口回显写 stdout、键盘输入转发、--events/--stdin 流、--eeprom 读镜像文件、--seed 文本转整数、--media-root 按当前目录转绝对路径；interruptible 的命令收到 main 给的 signal（Ctrl+C）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import * as api from './api.mjs';
import { EXIT, IterError } from './core/errors.mjs';

const need = (v, what, fix) => {
  if (!v) throw new IterError('USAGE', `missing ${what}`, { exit: EXIT.USAGE, fix });
  return v;
};
const fqbnOf = (f) => need(f.board, '--board <name|fqbn>', 'iterb boards --common  (e.g. -b uno, -b esp32-s3, -b pico)');
const port = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new IterError('USAGE', `invalid port "${v}"`, { exit: EXIT.USAGE, fix: '--gdb 3333' });
  return n;
};
/* --seed：十进制非负整数；范围（安全整数）由 api 统一校验 */
const seedOf = (v) => {
  if (!/^\d+$/.test(String(v))) throw new IterError('USAGE', `invalid seed "${v}": expected a non-negative integer`, { exit: EXIT.USAGE, fix: '--seed 42' });
  return Number(v);
};
const kb = (n) => (n == null ? '?' : `${n}`);
/* --data <dir> [--filesystem littlefs|spiffs] [--data-partition label] → api 的 data 描述 */
const dataOf = (f) => (f.data ? { dir: f.data, filesystem: f.filesystem, partition: f['data-partition'] } : undefined);
const dataLine = (d) => (d ? `  data ${d.filesystem}: ${d.files} file(s), ${d.bytes} bytes → 0x${d.partition.offset.toString(16)} (${d.partition.size} bytes${d.partition.label ? `, ${d.partition.label}` : ''})  ${d.image}` : '');
const DATA_USAGE = '  --data <dir>  also build a filesystem image of <dir> for the board\'s data partition: [--filesystem littlefs|spiffs] [--data-partition <label>] (ESP32 family, ESP8266)';
const toStdout = (s) => { process.stdout.write(s); };
/* --cpu：各核最后的 PC 与所在函数，再列最近窗口的热点 */
const cpuLines = (c) => [
  ...c.harts.map((h) => `  core ${h.hart}: pc ${h.pc}${h.function ? ` in ${h.function}` : ''}`),
  ...c.hot.map((h) => `    core ${h.hart} hot ${(h.share * 100).toFixed(1)}% ${h.function}`),
].join('\n');
/* 电路摘要：查不了的断言（ok:null）与不被支持的设备单独计数，不混进“通过” */
const circuitSummary = (r) => {
  const met = r.checks.filter((c) => c.ok === true).length; const unverifiable = r.checks.length - met;
  return `, ${Object.keys(r.devices).length} device(s), ${met} check(s) met${unverifiable ? `, ${unverifiable} unverifiable` : ''}${r.unsupported.length ? `, ${r.unsupported.length} unsupported device(s)` : ''}`;
};

/* sim 的终端外壳：--events 写 NDJSON（- = stdout），--stdin 逐行读实时刺激；核心仍是同一个 api.simulate */
async function simulateCli(ctx, { events, stdin, eepromFile, ...req }) {
  const eeprom = eepromFile ? [{ at: 0, data: await readFile(eepromFile).catch((e) => { throw new IterError('USAGE', `cannot read EEPROM image ${eepromFile}: ${e.code ?? e.message}`, { exit: EXIT.USAGE }); }) }] : undefined;
  const out = events ? (events === '-' ? process.stdout : createWriteStream(events)) : null;
  const control = stdin ? {} : undefined;
  const lines = stdin ? createInterface({ input: process.stdin }) : null;
  /* 一行一个刺激；格式错误或被拒（未知设备、没有电路）的行只报告给用户，后续行照常处理 */
  lines?.on('line', (line) => {
    if (!line.trim()) return;
    try { control.send(JSON.parse(line)); } catch (e) { ctx.log.info(`stdin: ${e.code ?? 'INVALID'}: ${e.message}`); }
  });
  try {
    return await api.simulate(ctx, { ...req, eeprom, control, onDeviceEvent: out ? (e) => out.write(`${JSON.stringify(e)}
`) : undefined });
  } finally {
    lines?.close();
    if (out && out !== process.stdout) await new Promise((resolve) => out.end(resolve));
  }
}

/* monitor 的终端外壳：人用时回显到 stdout 并把键盘输入转发到端口，结束后让 stdin 停止流动以便进程退出 */
async function monitorCli(ctx, req, { json, signal }) {
  const input = !json && process.stdin.isTTY ? process.stdin : undefined;
  try { return await api.monitor(ctx, { ...req, signal, onData: json ? undefined : toStdout, input }); }
  finally { input?.pause(); }
}

export const COMMANDS = {
  'runtime-info': {
    usage: 'iterb runtime-info [--json]      package version, API contract and runtime implementation identity',
    context: false,
    run: () => api.runtimeInfo(),
    human: (r) => `${r.package.name}@${r.package.version}  API ${r.apiVersion}\n${r.implementation.scope} ${r.implementation.algorithm}:${r.implementation.digest}`,
  },
  update: {
    usage: 'iterb update                     refresh all board indexes',
    run: (ctx) => api.update(ctx),
    human: (r) => [`indexes: ${r.updated.length} ok, ${r.failed.length} failed`, ...r.failed.map((f) => `  ✗ ${f.url}: ${f.error}`)].join('\n'),
  },
  search: {
    usage: 'iterb search <text>              find boards/platforms in all indexes',
    run: (ctx, { positional }) => api.search(ctx, positional.join(' ')),
    human: (r) => r.map((p) => `${p.platform}@${p.version}  ${p.name}\n${p.boards.slice(0, 12).map((b) => `    ${b}`).join('\n')}${p.boards.length > 12 ? `\n    … ${p.boards.length - 12} more` : ''}`).join('\n') || 'no match',
  },
  install: {
    usage: 'iterb install <vendor:arch[@version]|fqbn>   install a platform (tools are fetched on demand)',
    run: (ctx, { positional }) => api.install(ctx, need(positional[0], 'platform', 'iterb install arduino:avr')),
    human: (r) => `${r.id}@${r.version} → ${r.dir}`,
  },
  list: {
    usage: 'iterb list                       installed platforms',
    run: (ctx) => api.list(ctx),
    human: (r) => r.map((p) => `${p.id}@${p.version}${p.reused ? '  (reused from Arduino)' : ''}`).join('\n') || 'nothing installed',
  },
  remove: {
    usage: 'iterb remove <vendor:arch[@version]>',
    run: (ctx, { positional }) => api.remove(ctx, need(positional[0], 'platform')),
    human: (r) => `removed ${r.removed.join(', ') || 'nothing'}`,
  },
  boards: {
    usage: 'iterb boards [text] [--common]     installed boards (FQBNs); --common: short names usable as -b',
    args: { boolean: ['common'] },
    context: (flags) => !flags.common,
    run: (ctx, { positional, flags }) => (flags.common ? api.commonBoards(positional.join(' ')) : api.boards(ctx, positional.join(' '))),
    human: (r) => r.map((b) => (b.alias ? `${b.alias.padEnd(20)} ${b.name.padEnd(42)} ${b.fqbn}${b.note ? `\n${' '.repeat(21)}note: ${b.note}` : ''}` : `${b.fqbn.padEnd(44)} ${b.name}`)).join('\n')
      || 'no board matches (try: iterb boards --common, iterb search <text>)',
  },
  build: {
    usage: [
      'iterb build [sketch] -b <name|fqbn> [--output-dir d] [--build-dir d] [--clean] [--lock] [--library dir]… [--build-property k=v]… [--data dir]',
      DATA_USAGE,
      '  a directory with CMakeLists.txt and no .ino builds as a CMake project (no -b): [--build-type Debug] [--define K=V]… [--toolchain-file f]; CMake, Ninja and arm-none-eabi-gcc are managed',
    ].join('\n'),
    args: { alias: { b: 'board', o: 'output-dir' }, boolean: ['clean', 'lock'], repeat: ['library', 'build-property', 'define'] },
    run: (ctx, { flags, positional }) => api.build(ctx, {
      sketch: positional[0] ?? '.', fqbn: flags.board, outputDir: flags['output-dir'], buildDir: flags['build-dir'],
      clean: flags.clean, lock: flags.lock, libraries: flags.library ?? [], properties: flags['build-property'] ?? [],
      buildType: flags['build-type'], defines: flags.define ?? [], toolchainFile: flags['toolchain-file'], data: dataOf(flags),
    }),
    human: (r) => (r.kind === 'cmake' ? [
      `✓ ${r.chip ?? 'CMake project'} (${r.buildType})  ${r.timings.total} ms  ${r.tools.join(' · ')}`,
      r.size ? `  program ${kb(r.size.program)} bytes, data ${kb(r.size.data)} bytes` : '',
      ...r.artifacts.map((a) => `  ${a.path}`),
    ].filter(Boolean).join('\n') : [
      `✓ ${r.fqbn}  ${r.timings.total} ms  (compiled sketch ${r.compiled.sketch}, libraries ${r.compiled.libraries}, core ${r.compiled.coreCacheHit ? 'cached' : r.compiled.core})`,
      r.size ? `  program ${kb(r.size.program)}/${kb(r.size.maxProgram)} bytes, data ${kb(r.size.data)}/${kb(r.size.maxData)} bytes` : '',
      ...r.libraries.map((l) => `  lib ${l.name} ${l.version}`),
      ...r.artifacts.map((a) => `  ${a.path}`),
      dataLine(r.data),
      r.lockFile ? `  locked → ${r.lockFile}` : '',
    ].filter(Boolean).join('\n')),
  },
  dev: {
    usage: [
      'iterb dev [sketch] -b <name|fqbn> [-p port | --sim | --virtual] [--baud 115200] [--duration 10s]',
      '  watch the sketch; on every save: incremental build, then flash + serial monitor (-p), simulate (--sim) or virtual flash',
    ].join('\n'),
    args: { alias: { b: 'board', p: 'port' }, boolean: ['sim', 'virtual'] },
    interruptible: true,
    run: (ctx, { flags, positional, signal }) => api.dev(ctx, {
      sketch: positional[0] ?? '.', fqbn: fqbnOf(flags), port: flags.port, sim: flags.sim, virtual: flags.virtual, baud: flags.baud, duration: flags.duration,
      signal, onOutput: toStdout,
    }),
    human: (r) => `stopped after ${r.cycles} cycle(s)`,
  },
  debug: {
    usage: [
      'iterb debug [sketch] -b <name|fqbn> [--info] [--port 3333]   on-chip debugging through the platform\'s OpenOCD + gdb',
      '  --info  print the resolved debug configuration (executable, gdb, OpenOCD scripts, SVD; same data as arduino-cli debug -I)',
      '  otherwise: build, start OpenOCD as a GDB server on --port and print the gdb command; Ctrl+C to stop',
    ].join('\n'),
    args: { alias: { b: 'board' }, boolean: ['info'] },
    interruptible: true,
    run: (ctx, { flags, positional, signal }) => api.debug(ctx, { sketch: positional[0] ?? '.', fqbn: fqbnOf(flags), info: flags.info, port: flags.port ? port(flags.port) : undefined, signal }),
    human: (r) => (r.serverConfiguration
      ? [`gdb     ${r.gdb}`, `elf     ${r.executable}`, `server  ${r.serverPath} ${r.serverConfiguration.scripts.map((s) => `-f ${s}`).join(' ')}`, r.svdFile ? `svd     ${r.svdFile}` : ''].filter(Boolean).join('\n')
      : `debug session ended (${r.reason})`),
  },
  upload: {
    usage: [
      'iterb upload [sketch] -b <name|fqbn> -p <port> [--build-dir d] [--input-dir d] [--verify] [--virtual] [--data dir [--data-only]]',
      `${DATA_USAGE}; written to its partition after the firmware, --data-only writes just the image`,
    ].join('\n'),
    args: { alias: { b: 'board', p: 'port' }, boolean: ['verify', 'virtual', 'data-only'] },
    run: (ctx, { flags, positional }) => api.upload(ctx, {
      sketch: positional[0] ?? '.', fqbn: fqbnOf(flags), port: flags.port, buildDir: flags['build-dir'], inputDir: flags['input-dir'], verify: flags.verify, virtual: flags.virtual,
      data: dataOf(flags), dataOnly: flags['data-only'],
    }),
    human: (r) => (r.virtual
      ? `${r.virtual.identical ? '✓' : '✗'} virtual ${r.virtual.mcu} via ${r.tool} (${r.virtual.protocol}): ${r.virtual.bytesWritten} bytes in ${r.virtual.writes} pages, ${r.virtual.covered - r.virtual.mismatched}/${r.virtual.covered} match` +
        (r.virtual.readbackRun?.serial !== undefined ? `; read-back flash ran: ${JSON.stringify(r.virtual.readbackRun.serial.slice(0, 40))}` : '')
      : [`✓ uploaded to ${r.port} with ${r.tool}`, dataLine(r.data)].filter(Boolean).join('\n')),
  },
  ports: {
    usage: 'iterb ports                      serial ports with matching boards',
    run: (ctx) => api.ports(ctx),
    human: (r) => r.map((p) => `${p.address.padEnd(28)} ${p.label ?? ''} ${p.vid ? `${p.vid}:${p.pid}` : ''} ${p.boards.join(' ')}`).join('\n') || 'no serial ports',
  },
  monitor: {
    usage: 'iterb monitor -p <port> [--baud 115200] [--timeout 10s] [--until <regex>]',
    args: { alias: { p: 'port' } },
    interruptible: true,
    run: (ctx, { flags, signal }) => monitorCli(ctx, { port: need(flags.port, '--port'), baud: flags.baud, timeout: flags.timeout, until: flags.until }, { json: flags.json, signal }),
    human: () => undefined,
  },
  sim: {
    usage: [
      'iterb sim [sketch] -b <name|fqbn> [--duration 2s] [--until <regex>] [--expect <regex>]… [--gdb <port>] [--cpu] [--build-dir d] [--library dir]… [--build-property k=v]… [--circuit file.json] [--media-root dir]… [--unsupported fail|report] [--events file.ndjson] [--stdin] [--realtime] [--seed <n>] [--eeprom image.bin]',
      '  engines: avr8js (AVR) · esp-emu (ESP32-C3/C5/C6/H2/P4/S3) · QEMU (classic ESP32) · rp2040js (RP2040) · Renode (STM32F1, STM32F4, SAMD21, R4 WiFi, Due, Wio)',
      '  a directory with CMakeLists.txt and no .ino simulates as a CMake project (no -b): [--chip STM32F407VE] [--build-type Debug] [--define K=V]… [--toolchain-file f]; the chip defaults to the CubeMX .ioc',
      '  --until   stop as soon as the serial output matches   --expect  fail (exit 1) unless the serial output matches (repeatable)',
      '  --gdb     run until Ctrl+C with a GDB server on <port> (QEMU, Renode, rp2040js)',
      '  --cpu     sample the CPU while it runs and report where each core ended up and its hottest functions (esp-emu: ESP32-C3/C5/C6/H2/P4/S3)',
      '  --circuit wire peripherals to the firmware (devices, timed stimuli, state assertions at a time or over a from/to window); iterb sim-devices lists the types',
      '  --media-root  a directory stimuli may read files from (vc0706 frame {file}; repeatable, relative files resolve against the first); without it file arguments are rejected',
      '  --unsupported report  list devices the engine cannot host in the result (unsupported[], their checks unverifiable) instead of failing',
      '  --events  write the device event stream as NDJSON (- = stdout, only without --json)',
      '  --stdin   read live stimuli as NDJSON from stdin   --realtime  pace simulated time to the wall clock',
      '  --seed <n>  run seed for the hardware random numbers the firmware gets (ESP32 family with --circuit: esp_random, esp_fill_random, unseeded random()): the same seed gives the same numbers; default 0, reported as random.seed in the result',
      '  --eeprom  initial AVR EEPROM contents from a raw binary file (from address 0; the rest stays erased at 0xFF)',
      `${DATA_USAGE}; placed in the simulated flash (esp-emu, QEMU classic ESP32)`,
    ].join('\n'),
    args: { alias: { b: 'board' }, repeat: ['expect', 'define', 'library', 'build-property', 'media-root'], boolean: ['stdin', 'realtime', 'cpu'] },
    interruptible: true,
    run: (ctx, { flags, positional, signal }) => simulateCli(ctx, {
      sketch: positional[0] ?? '.', fqbn: flags.board, duration: flags.duration, buildDir: flags['build-dir'], signal, onSerial: flags.json ? undefined : toStdout,
      libraries: flags.library, properties: flags['build-property'],
      chip: flags.chip, buildType: flags['build-type'], defines: flags.define ?? [], toolchainFile: flags['toolchain-file'],
      until: flags.until, expect: flags.expect ?? [], gdb: flags.gdb ? port(flags.gdb) : undefined, cpu: flags.cpu || undefined,
      circuit: flags.circuit, mediaRoots: flags['media-root']?.map((dir) => path.resolve(dir)), unsupported: flags.unsupported, events: flags.events, stdin: flags.stdin, realtime: flags.realtime, eepromFile: flags.eeprom,
      seed: flags.seed === undefined ? undefined : seedOf(flags.seed),
      data: dataOf(flags),
    }),
    human: (r) => `✓ ${r.engine}: ran ${r.simulatedMs} ms (${r.stoppedBy}), ${r.serial.length} serial bytes, ${r.pins.length} pin changes${r.expectations ? `, ${r.expectations.length} expectation(s) met` : ''}${r.devices ? circuitSummary(r) : ''}${r.data ? `\n${dataLine(r.data)}` : ''}${r.cpu ? `\n${cpuLines(r.cpu)}` : ''}`,
  },
  'sim-devices': {
    usage: 'iterb sim-devices   list the peripheral types a circuit can use (pins, parameters, actions, required engine capabilities)',
    run: () => api.simDevices(),
    human: (r) => r.map((d) => `${d.type.padEnd(14)} pins: ${[...d.pins, ...d.optionalPins.map((p) => `[${p}]`)].join(' ')}${d.actions.length ? `   actions: ${d.actions.join(' ')}` : ''}`).join('\n'),
  },
  lib: {
    usage: 'iterb lib search <text> | lib install <name[@version]> | lib list',
    run: (ctx, { positional }) => api.lib(ctx, positional),
    human: (r) => {
      if (Array.isArray(r)) return r.map((l) => `${l.name}@${l.version}${l.sentence ? `  ${l.sentence}` : ''}`).join('\n') || 'no library';
      return r.dir ? `${r.name}@${r.version} → ${r.dir}` : `library index: ${r.libraries} libraries`;
    },
  },
  new: {
    usage: 'iterb new <dir>                   create a sketch skeleton (<dir>/<Name>.ino)',
    run: (ctx, { positional }) => api.newSketch(ctx, need(positional[0], 'sketch directory', 'iterb new Blink')),
    human: (r) => `✓ ${r.file}`,
  },
  gc: {
    usage: 'iterb gc [--all|--build]          free regenerable caches, trim object/discovery caches to ITERB_CACHE_LIMIT (--all: core, object and discovery caches and downloads too; --build: only the build cache — build directories, object and discovery caches, nothing else)',
    args: { boolean: ['all', 'build'] },
    run: (ctx, { flags }) => api.gc(ctx, { all: flags.all, ...(flags.build ? { scope: 'build' } : {}) }),
    human: (r) => `freed ${(r.freedBytes / 1048576).toFixed(1)} MB`,
  },
  mirror: {
    usage: 'iterb mirror export <dir>         export downloaded archives as a sha256 mirror tree (serve it, then ITERB_MIRRORS=<url>)',
    run: (ctx, { positional }) => api.mirror(ctx, positional),
    human: (r) => `exported ${r.files.length} archives → ${r.dir}`,
  },
  doctor: {
    usage: 'iterb doctor                     environment check',
    run: (ctx) => api.doctor(ctx),
    human: (r) => r.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`).join('\n'),
  },
};

export function usage() {
  return `iterb — fast, light, open toolchain to build, flash and simulate any Arduino-ecosystem board

${Object.values(COMMANDS).map((c) => `  ${c.usage.split('\n')[0]}`).join('\n')}

global: --json (one envelope on stdout, NDJSON progress events on stderr) · --verbose · --quiet · <command> --help
env:    ITERB_HOME · ITERB_INDEXES=<url,url> · ITERB_JOBS · ITERB_CACHE_LIMIT=2G · ITERB_REUSE_ARDUINO=0 · ITERB_MIRROR=auto|cn|off · ITERB_NATIVE_ESPTOOL=0 · ITERB_NATIVE_CMD=0 · ITERB_NATIVE_MEMO=0
`;
}
