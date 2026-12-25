/**
 * [INPUT]: 依赖 node:child_process。
 * [OUTPUT]: 对外提供 run(cmd, args, opts) → {code, stdout, stderr, signal, timedOut, timeoutMs?, droppedBytes?}（droppedBytes：输出超过 maxBuffer 后没留下的字节数，不静默丢）（opts.binary 时 stdout/stderr 是原始字节 Buffer）、killTree、longTimeout(done, ms) → 取消函数（时长不受单个定时器 2^31-1 ms 的上限约束）。
 * [POS]: core 的唯一子进程入口；不经 shell、超时/中止杀整棵进程树（run 内部在 Windows 上异步发出 taskkill，不卡事件循环；导出的 killTree 同步），编译、烧录、仿真全部经由它。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawn, spawnSync } from 'node:child_process';

const WIN = process.platform === 'win32';

/* setTimeout 的时长存成 32 位有符号整数，超过 2^31-1 ms（约 24.8 天）会被 Node 改成 1 ms、立刻触发；这里分段等满 */
const TIMER_MAX_MS = 2 ** 31 - 1;
export function longTimeout(done, ms) {
  let timer;
  const wait = (left) => {
    const part = Math.min(left, TIMER_MAX_MS);
    timer = setTimeout(() => (left > part ? wait(left - part) : done()), part);
  };
  wait(ms);
  return () => clearTimeout(timer);
}

/** 结束整棵进程树：POSIX 用进程组，Windows 用 taskkill /T。 */
export function killTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
}

/* ------------------------------------------------------------------ *
 *  run() 自己的超时/中止：结果本来就由子进程的 close 事件给出（整棵树的 stdio 都关了才触发），不需要等 taskkill 返回。
 *  Windows 上同步 taskkill 一次 0.3-1 s，会把事件循环整段卡住（并行预处理里撤销十几个推测就是十几秒），所以这里异步发出；
 *  taskkill 起不来时退回直接杀主进程。对外的 killTree 保持同步：调用方（QEMU 关电、调试服务器）杀完紧接着清理目录。
 * ------------------------------------------------------------------ */
function stopTree(child) {
  if (!WIN) { killTree(child); return; }
  if (!child.pid || child.exitCode !== null) return;
  const k = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  k.on('error', () => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } });
  k.unref();
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {{cwd?: string, env?: object, timeoutMs?: number, signal?: AbortSignal,
 *          input?: string, onStdout?: (s: string) => void, onStderr?: (s: string) => void,
 *          maxBuffer?: number, binary?: boolean}} [opts]
 *   binary：stdout/stderr 不按 UTF-8 解码、返回原始字节（Windows 上旧 GCC 按 ANSI 代码页输出路径）。
 */
export function run(cmd, args, opts = {}) {
  const maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true,
        detached: !WIN, stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e.message), spawnError: e });
      return;
    }
    const out = []; const err = []; let size = 0; let dropped = 0; let timedOut = false;
    const collect = (buf, chunk, cb) => {
      const s = opts.binary ? chunk : chunk.toString();
      if (size < maxBuffer) { buf.push(s); size += s.length; } else dropped += chunk.length;
      cb?.(s);
    };
    child.stdout.on('data', (c) => collect(out, c, opts.onStdout));
    child.stderr.on('data', (c) => collect(err, c, opts.onStderr));
    if (opts.input !== undefined) child.stdin.end(opts.input);
    const stopTimer = opts.timeoutMs ? longTimeout(() => { timedOut = true; stopTree(child); }, opts.timeoutMs) : null;
    const onAbort = () => stopTree(child);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => err.push(opts.binary ? Buffer.from(String(e.message)) : String(e.message)));
    child.on('close', (code, signal) => {
      stopTimer?.();
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ code: code ?? -1, signal, timedOut, ...(timedOut ? { timeoutMs: opts.timeoutMs } : {}), ...(dropped ? { droppedBytes: dropped } : {}), stdout: opts.binary ? Buffer.concat(out) : out.join(''), stderr: opts.binary ? Buffer.concat(err) : err.join('') });
    });
  });
}
