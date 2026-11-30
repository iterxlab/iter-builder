/**
 * [INPUT]: 依赖 core/config 的 dirs、core/fsx 的 sha256/writeFileAtomic，build/outputs 的 mergehex，./cmd-shell 的 runCmd，./esptool-shim 的 parseEsptool/runJob。
 * [OUTPUT]: 对外提供 builtin(cmd, {cwd}) → 是否已进程内完成（mergehex；Windows 构建的 esptool 与 cmd /c 钩子，路径按配方工作目录解析）、
 *           useNativeTools(ctx, props)（构建时：POSIX 把 esptool 换成替身，Windows 写 iterb.native.* 标记）。
 * [POS]: native 的入口；“外部工具的进程内实现”统一从这里接入构建：直接调用走 builtin，
 *        POSIX 上配方/钩子（含 bash -c 字符串里）引用的工具走替身脚本；Windows 上钩子是 cmd /c 字符串，整条由 cmd-shell 解释——同一份实现。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirs } from '../core/config.mjs';
import { exists, sha256, writeFileAtomic } from '../core/fsx.mjs';
import { runCmd } from './cmd-shell.mjs';
import { parseEsptool, runJob } from './esptool-shim.mjs';
import { partitionsMemo } from './partitions-memo.mjs';

const SHIM = fileURLToPath(new URL('./esptool-shim.mjs', import.meta.url));
const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * 配方直接调用的内置工具：mergehex；Windows 构建里（cmd.native 由 useNativeTools 经属性标记）还有 esptool、cmd /c 钩子
 * 与 gen_esp32part 的结果记忆。返回 true：已完成；false：由调用方照旧启动真工具；函数：启动真工具、成功后调用它（记下结果）。
 * 参数或文件状态没完全理解就返回 false；esptool 进程内失败同样交还真工具（与替身脚本一致）。
 */
export async function builtin(cmd, { cwd = process.cwd() } = {}) {
  const name = cmd.argv[0].split(/[\\/]/).pop().replace(/\.exe$/i, '');
  const native = cmd.native ?? {};
  if (native.memo) {
    const memo = await partitionsMemo(cmd.argv, { cwd, dir: native.memo });
    if (memo) return memo.hit || memo.store;
  }
  if (native.cmd && name.toLowerCase() === 'cmd') {
    return runCmd(cmd.argv, { cwd, env: process.env, external: async (argv, at) => {
      const job = esptoolJob(native.esptool, argv, at);
      return job && (() => runJob(job, at));
    } });
  }
  const esptool = esptoolJob(native.esptool, cmd.argv, cwd);
  if (esptool) return runJob(esptool, cwd).then(() => true, () => false);
  if (name !== 'mergehex') return false;
  const { mergeHexFiles, parseMergehexArgs } = await import('../build/outputs.mjs');
  const job = parseMergehexArgs(cmd.argv.slice(1));
  if (!job) return false;
  await mergeHexFiles(job.inputs.map((file) => path.resolve(cwd, file)), path.resolve(cwd, job.output));
  return true;
}

/* argv[0] 正是被标记的真 esptool（Windows 路径不分大小写）且参数完全理解 → 进程内 job */
function esptoolJob(real, argv, cwd) {
  if (!real || path.resolve(cwd, argv[0]).toLowerCase() !== path.resolve(real).toLowerCase()) return null;
  return parseEsptool(argv.slice(1));
}

/* esptool 替身：sh 脚本 exec node shim <真 esptool>；按真路径分目录，内容不变就不重写。
 * Windows 上配方不经 shell 启动、.cmd 替身无法直接 spawn：不改工具路径，只用属性标记，由 builtin 按 argv[0]
 * 识别真 esptool 与 cmd /c 钩子在进程内完成。ITERB_NATIVE_ESPTOOL=0 / ITERB_NATIVE_CMD=0 分别关闭 */
export async function useNativeTools(ctx, props) {
  if (process.platform === 'win32' && ctx.env.ITERB_NATIVE_CMD !== '0') props.set('iterb.native.cmd', '1');
  if (process.platform === 'win32' && ctx.env.ITERB_NATIVE_MEMO !== '0') props.set('iterb.native.memo', path.join(dirs(ctx.env).cache, 'native', 'memo'));
  if (ctx.env.ITERB_NATIVE_ESPTOOL === '0' || !props.has('tools.esptool_py.path')) return;
  const real = path.join(props.resolve('tools.esptool_py.path'), props.resolve('tools.esptool_py.cmd'));
  if (!(await exists(real))) return;
  if (process.platform === 'win32') { props.set('iterb.native.esptool', real); return; }
  const dir = path.join(dirs(ctx.env).cache, 'native', sha256(real).slice(0, 16));
  const file = path.join(dir, 'esptool');
  /* 宿主注入的 Node（Electron 里是自身 + ELECTRON_RUN_AS_NODE=1）；未注入时就是当前 Node */
  const node = ctx.node ?? { execPath: process.execPath, env: {} };
  const envs = Object.entries(node.env).map(([k, v]) => `export ${k}=${q(String(v))}\n`).join('');
  const body = `#!/bin/sh\n${envs}exec ${q(node.execPath)} ${q(SHIM)} ${q(real)} "$@"\n`;
  if ((await fs.readFile(file, 'utf8').catch(() => '')) !== body) {
    await fs.mkdir(dir, { recursive: true });
    await writeFileAtomic(file, body);
    await fs.chmod(file, 0o755);
  }
  props.set('tools.esptool_py.path', dir);
  props.set('tools.esptool_py.cmd', 'esptool');
}
