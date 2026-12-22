/**
 * [INPUT]: 依赖 arduino/properties 的 splitQuoted/recipeKeys，core/proc 的 run，core/tool-output 的 toolDetails/toolReason/withFirstError，native 的 builtin（内置 mergehex 等），./search 的 runSearched。
 * [OUTPUT]: 对外提供 recipeCommand(props, key, vars)（带 useNativeTools 的 iterb.native.* 标记）、runCommand(cmd, opts)（编译不限时，靠 opts.signal 取消；只有烧录给 opts.timeoutMs；opts.slots 给了就在子进程运行期间占一个并发槽；带 cmd.search 的编译命令按缩短的 include 搜索链执行，结果与原命令相同；先问 native 的 builtin：mergehex，Windows 构建的 esptool、cmd /c 钩子与 gen_esp32part 记忆）、commandError(cmd, r, label)、runRecipe、runHooks、quoteList、pool、responseFileDigests(lines, cwd)、buildRecipeContext（Windows 非 ASCII 构建目录：工具以构建目录为 cwd、file 映射输入输出路径、relative: true；否则在 RECIPE_CWD 属性给的固定工作目录执行）、RECIPE_CWD、recipeCwd(cacheDir)。
 * [POS]: build 的执行原语。普通配方直传参数。Windows 的 ESP32 预链接批处理仅由固定解释器入口执行。钩子按字典序执行，失败的消息先给首条报错，details 带完整 stdout / stderr 与可执行 fix。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { sha256, sha256FileCached } from '../core/fsx.mjs';
import { run } from '../core/proc.mjs';
import { recipeKeys, splitQuoted } from '../arduino/properties.mjs';
import { builtin } from '../native/index.mjs';
import { runSearched } from './search.mjs';

/* ------------------------------------------------------------------ *
 *  配方子进程的固定工作目录（属性 RECIPE_CWD，build 设为 recipeCwd(env) = <ITERB_HOME>/cache/cwd）。
 *  调用方从哪个目录启动 iterb（哪个工作树、哪个宿主进程）不是构建输入，可 GCC 把自己的 cwd 写进 -g 的 DW_AT_comp_dir（LTO 链接同样），
 *  继承它就让同一编译单元的目标文件逐字节随调用方而变：全局目标文件缓存只能在同一 cwd 下命中，core.a 与 ELF 也随之不同。
 *  平台配方里的路径都是绝对路径（arduino-cli 的 cwd 本就是调用方随意的目录，配方不能依赖它），固定下来只改变这一个字段。
 *  没设时（烧录、调试等构建之外的配方）照旧继承调用方的 cwd；Windows 非 ASCII 构建目录另有自己的 cwd（下面的 relative 模式）。
 * ------------------------------------------------------------------ */
export const RECIPE_CWD = 'iterb.recipe.cwd';

/** 构建配方的固定工作目录（建好）。 */
export async function recipeCwd(cacheDir) {
  const dir = path.join(cacheDir, 'cwd');
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Windows GCC's response-file link and binutils' file readers disagree about
 * the encoding of non-ASCII absolute paths. Pass the build directory through
 * Node's Unicode cwd API, and expand non-ASCII paths relative to it instead.
 * Keep ASCII toolchain paths absolute: prepending a deep cwd to ../ paths can
 * exceed legacy GCC's MAX_PATH buffer even when the normalized path is short.
 * Keep the original properties for artifact collection and cache keys. Hooks
 * use the same context, including Python tools that print their output paths.
 * relative: true only in that mode (paths in the command are relative to cwd).
 * Otherwise the recipe runs in the fixed RECIPE_CWD when the build set one.
 */
export function buildRecipeContext(props, opts = {}) {
  const buildPath = props.resolve('build.path');
  if (process.platform !== 'win32' || !/[^\x00-\x7f]/.test(buildPath)) {
    const cwd = props.get(RECIPE_CWD);
    return { props, opts: cwd ? { ...opts, cwd } : opts, file: (value) => value, relative: false };
  }
  const cwd = path.resolve(buildPath);
  const file = (value) => path.isAbsolute(value) && /[^\x00-\x7f]/.test(value) ? path.relative(cwd, value) || '.' : value;
  const local = props.clone();
  local.set('build.path', '.');
  for (const key of ['build.source.path', 'sketch_path']) {
    if (props.has(key)) local.set(key, file(props.resolve(key)));
  }
  return { props: local, opts: { ...opts, cwd }, file, relative: true };
}

const EMPTY_SHA256 = sha256('');

/** 命令里 @file 引用的响应文件及其内容摘要：编译选项可能藏在文件里（STM32 的 build_opt.h），命令文本不变也算变了。 */
export async function responseFileDigests(lines, cwd = process.cwd()) {
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes('@')) continue;
    let pos = 0;
    while (true) {
      const at = line.indexOf('@', pos);
      if (at < 0) break;
      let start = at + 1;
      if (start < line.length && line.charCodeAt(start) === 34) start++; /* '"' */
      let end = start;
      while (end < line.length) {
        const c = line.charCodeAt(end);
        if (c === 34 || c <= 32 || (c >= 160 && /\s/.test(line[end]))) break;
        end++;
      }
      if (end > start) seen.add(line.slice(start, end));
      pos = end;
    }
  }
  if (seen.size === 0) return [];
  const files = [...seen];
  return Promise.all(files.map(async (file) => [file, await sha256FileCached(path.resolve(cwd, file)).catch(() => EMPTY_SHA256)]));
}

/** 多个路径 → `"a" "b"`，与 Arduino 的 {includes}/{object_files} 形状一致。 */
export function quoteList(items, prefix = '') {
  const len = items.length;
  if (len === 0) return '';
  let out = `"${prefix}${items[0]}"`;
  for (let i = 1; i < len; i++) out += ` "${prefix}${items[i]}"`;
  return out;
}

const hasOwn = Object.prototype.hasOwnProperty;

/** 展开一条配方（vars 临时覆盖，不克隆共享属性表、也不污染它）。 */
export function recipeCommand(props, key, vars = null) {
  let hasVars = false;
  if (vars) {
    for (const _ in vars) {
      if (hasOwn.call(vars, _)) { hasVars = true; break; }
    }
  }
  const raw = hasVars && hasOwn.call(vars, key) ? String(vars[key]) : props.get(key);
  if (raw === undefined || raw === '') {
    throw fail('RECIPE_MISSING', `platform does not define ${key}`, { exit: EXIT.ENV, fix: 'the platform is incomplete or unsupported; try another version' });
  }
  const v = hasVars ? vars : null;
  const line = props.expand(raw, v);
  const argv = splitQuoted(line);
  /* useNativeTools 在 Windows 构建里写的标记：builtin 据此进程内执行真 esptool、cmd /c 钩子，记忆 gen_esp32part 结果 */
  const esptool = v && hasOwn.call(v, 'iterb.native.esptool') ? String(v['iterb.native.esptool']) : props.get('iterb.native.esptool');
  const cmdFlag = (v && hasOwn.call(v, 'iterb.native.cmd') ? String(v['iterb.native.cmd']) : props.get('iterb.native.cmd')) === '1';
  const memo = v && hasOwn.call(v, 'iterb.native.memo') ? String(v['iterb.native.memo']) : props.get('iterb.native.memo');
  return esptool || cmdFlag || memo ? { key, line, argv, native: { esptool, cmd: cmdFlag, memo } } : { key, line, argv };
}

// Windows 不允许直接 spawn .cmd。只接受平台预链接的两个目录参数。
// 环境变量一次展开已引用的路径，不执行配方原文，也不改变普通工具的参数解析。
function runTool(key, argv, opts) {
  if (process.platform !== 'win32' || !/^recipe\.hooks\.linking\.prelink\.\d+\.pattern$/.test(key)
    || argv.length !== 3 || path.basename(argv[0]).toLowerCase() !== 'configure_link_libs.cmd'
    || !path.isAbsolute(argv[0]) || argv.some((arg) => /["\r\n]/.test(arg))) {
    return run(argv[0], argv.slice(1), opts);
  }
  const env = { ...process.env, ITERB_ESP_LINK: argv.map((arg) => `"${arg}"`).join(' ') };
  return run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/v:off', '/s', '/c', '%ITERB_ESP_LINK%'], { ...opts, env });
}

/* slots：子进程并发上限（build 传进程唯一的 processJobLimit）；只在真正起子进程时占一个槽，进程结束（含超时、取消被杀）即归还。
 * 进程内执行的 builtin 不占槽。烧录等不传 slots 的调用不受限。
 * 编译、链接没有时限：大工程、慢机器跑多久都是在干活，要停由调用方的 signal 停；timeoutMs 只给会卡在硬件上的烧录工具用。 */
export async function runCommand(cmd, { log, signal, cwd, label, stream, slots, timeoutMs } = {}) {
  cwd ??= cmd.cwd;
  log?.verbose(cmd.line);
  const done = await builtin(cmd, { cwd });
  if (done === true) return { code: 0, stdout: '', stderr: '' };
  const tee = stream ? (s) => process.stderr.write(s) : undefined;
  const release = slots ? await slots.acquire(signal, label ?? cmd.key) : null;
  let r;
  try {
    /* cmd.search（编译单元）：按缩短的 include 搜索链执行，结果与原命令逐字节相同（./search） */
    r = await runSearched(cmd, (argv) => runTool(cmd.key, argv, { signal, cwd, timeoutMs, onStdout: tee, onStderr: tee }), { signal });
  } finally {
    release?.();
  }
  if (r.code !== 0) throw commandError(cmd, r, label);
  if (typeof done === 'function') await done(); // 真工具成功之后才记下结果
  return r;
}

/** 子进程失败 → IterError（超时/起不来/退出码，带完整命令与输出尾部、宿主问题的 fix）；runCommand 与依赖发现共用。 */
export function commandError(cmd, r, label) {
  const reason = r.timedOut ? 'timed out' : r.spawnError ? `cannot start ${cmd.argv[0]}` : r.signal ? `killed by ${r.signal}` : `exit ${r.code}`;
  return fail(hostCode(r), `${label ?? cmd.key} failed (${reason})`, {
    details: { command: cmd.line, stdout: r.stdout.slice(-8000), stderr: r.stderr.slice(-8000) },
    exit: r.spawnError || /ENOENT|EBADARCH|-86/.test(r.stderr) ? EXIT.ENV : EXIT.ERROR, fix: hostFix(cmd.argv[0], r),
  });
}

/* 宿主问题翻译成可执行的修复：找不到命令（平台要求的宿主工具）、架构不符（只有 32 位/x86 二进制） */
function hostCode(r) {
  if (/ENOENT/.test(r.stderr)) return 'HOST_TOOL_MISSING';
  if (/EBADARCH|error -86/.test(r.stderr)) return 'HOST_UNSUPPORTED';
  return 'COMMAND_FAILED';
}

function hostFix(exe, r) {
  if (/ENOENT/.test(r.stderr)) {
    const name = exe.split(/[\\/]/).pop();
    return name === 'python' ? 'this platform calls "python": install Python 3 and make "python" resolve to it (e.g. brew install python && ln -s $(which python3) /usr/local/bin/python)'
      : `this platform requires "${name}" on PATH (e.g. pip install ${name} for adafruit-nrfutil)`;
  }
  if (/EBADARCH|error -86/.test(r.stderr)) {
    /* Apple 芯片上 x86_64 工具（Arduino 官方 AVR/SAMD 工具链就是）需要 Rosetta；真 32 位程序则无解 */
    return process.platform === 'darwin' && process.arch === 'arm64'
      ? 'this Intel (x86_64) toolchain needs Rosetta: softwareupdate --install-rosetta --agree-to-license  (32-bit tools cannot run at all: use a newer platform version)'
      : 'the toolchain binary is built for another CPU architecture; use a newer platform version or another host';
  }
  return undefined;
}

export function runRecipe(props, key, vars, opts) {
  return runCommand(recipeCommand(props, key, vars), opts);
}

/** recipe.hooks.<stage>.*.pattern 按字典序依次执行。 */
export async function runHooks(props, stage, opts) {
  const context = buildRecipeContext(props, opts);
  for (const key of recipeKeys(props, `recipe.hooks.${stage}.`)) await runRecipe(context.props, key, {}, { ...context.opts, label: key });
}

/** 有界并发：n 个 worker 拉取任务；首个失败立即中止其余（不吞错）。 */
export async function pool(tasks, n) {
  const results = new Array(tasks.length); let next = 0; let failed = null;
  const worker = async () => {
    while (!failed && next < tasks.length) {
      const i = next++;
      try { results[i] = await tasks[i](); } catch (e) { failed ??= e; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, tasks.length)) }, worker));
  if (failed) throw failed;
  return results;
}
