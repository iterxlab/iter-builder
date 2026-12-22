/**
 * [INPUT]: 依赖 arduino/context 的 resolveBoard/ensureReferencedTools，build/index 的 build/defaultBuildDir，arduino/sketch 的 loadSketch，node:child_process。
 * [OUTPUT]: 对外提供 debugInfo(ctx, {sketch, fqbn, platformVersion?}) → 调试配置、debugSession(ctx, {..., port?, lockedLibraries?, lockedLibraryArchives?, signal?}) → {info, reason}，
 *           以及纯函数 debugProps / customConfig / openocdArgs（测试锁住语义）。
 * [POS]: device 的真板调试层；按 Arduino 平台规范的 debug.* 属性（+ debug.additional_config 合并的芯片段）解析
 *        GDB 服务器（OpenOCD）、gdb、elf 与 SVD——与 arduino-cli `debug --info` 同一套数据，零芯片专用代码；
 *        会话 = 增量编译 → 按需安装 OpenOCD/gdb → 启动 OpenOCD（gdb_port）→ 打印 gdb 连接命令，signal 结束（Ctrl+C 由 CLI 转成 abort）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { killTree } from '../core/proc.mjs';
import { firstError, withFirstError } from '../core/tool-output.mjs';
import { ensureReferencedTools, resolveBoard } from '../arduino/context.mjs';
import { loadSketch } from '../arduino/sketch.mjs';
import { build, defaultBuildDir } from '../build/index.mjs';

const exe = (p) => (process.platform === 'win32' && p && !/\.exe$/i.test(p) ? `${p}.exe` : p);
const indexed = (sub, key) => [...sub.keys()].filter((k) => new RegExp(`^${key}\\.\\d+$`).test(k))
  .sort((a, b) => Number(a.split('.').pop()) - Number(b.split('.').pop())).map((k) => sub.get(k));

/* debug.additional_config=debug_config.<mcu>：该前缀下的键并入 debug.*（与 arduino-cli 相同的合并语义） */
export function debugProps(props) {
  const extra = props.resolve('debug.additional_config');
  if (extra) for (const [k, v] of props.subtree(extra)) props.set(`debug.${k}`, v);
  return props;
}

export function customConfig(props) {
  const out = {};
  for (const k of props.keys().filter((x) => x.startsWith('debug.cortex-debug.custom.'))) {
    const rest = k.slice('debug.cortex-debug.custom.'.length).split('.');
    const v = props.resolve(k);
    if (/^\d+$/.test(rest.at(-1))) (out[rest.slice(0, -1).join('.')] ??= [])[Number(rest.at(-1))] = v;
    else out[rest.join('.')] = v;
  }
  return out;
}

/** 板卡的调试配置；平台没声明 debug.* → DEBUG_UNSUPPORTED。按需安装 OpenOCD 与 gdb。 */
export async function debugInfo(ctx, req) {
  const sketch = await loadSketch(req.sketch);
  const buildPath = req.buildDir ?? defaultBuildDir(ctx.env, sketch.dir, req.fqbn);
  const board = await resolveBoard(ctx, req.fqbn, { sketch, buildPath, version: req.platformVersion });
  const p = debugProps(board.props);
  if (!p.get('debug.executable') || !p.get('debug.server')) {
    throw fail('DEBUG_UNSUPPORTED', `${board.fqbn} declares no debugger (debug.executable / debug.server)`, { exit: EXIT.ENV, fix: 'simulate it under a GDB server instead: iterb sim --gdb 3333' });
  }
  const keys = p.keys().filter((k) => k.startsWith('debug.'));
  await ensureReferencedTools(ctx, { ...board, props: p }, keys);
  const server = p.resolve('debug.server');
  const sub = p.subtree(`debug.server.${server}`);
  const resolve = (k) => p.expand(sub.get(k) ?? '');
  const scripts = [...indexed(sub, 'scripts'), ...(sub.get('script') ? [sub.get('script')] : [])].map((s) => p.expand(s));
  const toolchainPath = p.resolve('debug.toolchain.path'); const prefix = p.resolve('debug.toolchain.prefix');
  return {
    fqbn: board.fqbn, executable: p.resolve('debug.executable'), toolchain: p.resolve('debug.toolchain'),
    toolchainPath, toolchainPrefix: prefix, gdb: exe(path.join(toolchainPath, `${prefix}${prefix.endsWith('-') ? '' : '-'}gdb`)),
    server, serverPath: exe(resolve('path')), serverConfiguration: { path: exe(resolve('path')), scriptsDir: resolve('scripts_dir'), scripts },
    svdFile: p.resolve('debug.svd_file') || null, customConfigs: { 'cortex-debug': customConfig(p) },
  };
}

/* OpenOCD 参数：-s 脚本目录、每个脚本 -f、gdb 端口；只支持平台声明的 openocd 服务器 */
export function openocdArgs(info, port) {
  const c = info.serverConfiguration;
  return [...(c.scriptsDir ? ['-s', c.scriptsDir] : []), ...c.scripts.flatMap((f) => ['-f', f]), '-c', `gdb_port ${port}`, '-c', 'telnet_port disabled', '-c', 'tcl_port disabled'];
}

/** 真板调试会话：编译 → OpenOCD 作 GDB 服务器 → 打印 gdb 命令，直到 signal 结束（CLI 的 Ctrl+C）/ OpenOCD 退出。 */
export async function debugSession(ctx, req) {
  const port = req.port ?? 3333;
  await build(ctx, { sketch: req.sketch, fqbn: req.fqbn, platformVersion: req.platformVersion, buildDir: req.buildDir, lockedLibraries: req.lockedLibraries, lockedLibraryArchives: req.lockedLibraryArchives, signal: req.signal });
  const info = await debugInfo(ctx, req);
  if (info.server !== 'openocd') throw fail('DEBUG_SERVER_UNSUPPORTED', `debug server "${info.server}" is not supported yet (openocd only)`, { exit: EXIT.ENV });
  const args = openocdArgs(info, port);
  ctx.log.step(`debug ${path.basename(info.executable)} on ${info.fqbn}: OpenOCD GDB server on :${port} until stopped`);
  ctx.log.info(`  connect: "${info.gdb}" "${info.executable}" -ex "target extended-remote localhost:${port}"`);
  ctx.log.verbose(`${info.serverPath} ${args.join(' ')}`);
  let log = '';
  const reason = await new Promise((resolve, reject) => {
    const child = spawn(info.serverPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const collect = (d) => { log += d; ctx.log.verbose(String(d).trimEnd()); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    const stop = () => killTree(child);
    if (req.signal?.aborted) stop(); else req.signal?.addEventListener('abort', stop, { once: true });
    child.on('error', (e) => reject(fail('DEBUG_SERVER_FAILED', `cannot start OpenOCD: ${e.message}`, { exit: EXIT.ENV })));
    child.on('close', (code, sig) => { req.signal?.removeEventListener('abort', stop); resolve(sig || req.signal?.aborted ? 'stopped' : `exit ${code}`); });
  });
  if (reason !== 'stopped') {
    const first = firstError('', log);
    const details = { command: `${info.serverPath} ${args.join(' ')}`, ...(first ? { firstError: first } : {}), log };
    throw fail('DEBUG_PROBE_NOT_FOUND', withFirstError(`OpenOCD exited (${reason}) before a debugger attached`, details), {
      exit: EXIT.ENV, details,
      fix: 'connect the board over its debug USB (ESP32-S3/C3/C6/H2/P4: the native USB-JTAG port; RP2040/STM32: a CMSIS-DAP/ST-Link probe) and retry',
    });
  }
  return { info, port, reason };
}
