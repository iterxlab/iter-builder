/**
 * [INPUT]: 依赖 core/config 的 homeDir，core/errors 的 IterError，node:fs。
 * [OUTPUT]: 对外提供 firstError(stdout, stderr)（工具输出里第一条真正的报错）、toolDetails(command, r) → {command, stdout, stderr, firstError?}（输出完整，不截）、
 *           toolReason(r)（怎么结束的：超时 / 起不来 / 被信号杀 / 退出码）、withFirstError(message, details)、saveToolOutput(env, error)（把失败的完整输出写进 <ITERB_HOME>/logs，路径记进 details.logPath）。
 * [POS]: core 的“外部工具失败”唯一表述；配方、CMake、数据镜像、调试服务器、模拟器共用。根因通常在最前面，尾巴只是连带错误，所以从不只留尾巴。
 *        落盘在 api 门面做一次（hosted）：被并行推测丢弃的失败不写文件，交到调用方手里的失败一定有文件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { homeDir } from './config.mjs';
import { IterError } from './errors.mjs';

/* 日志按时间清理，不按数量：每次写入时顺手删掉放了 7 天以上的 */
const KEEP_MS = 7 * 24 * 60 * 60_000;

/* GCC / Clang / 链接器 / CMake / Python / esptool 的报错行。"error:" 必须带冒号：命令行里的 -Werror 不是报错 */
const ERROR_LINE = /(?:^|[\s:])(?:fatal |internal compiler )?error(?: [A-Z]+\d+)?\s*:|fatal (?:esptool\.py )?error occurred:|undefined reference to|multiple definition of|cannot find -l|region [`'].*overflowed|will not fit in region|^CMake Error|^[\w.]*(?:Error|Exception): /i;

function match(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const at = lines.findIndex((l) => ERROR_LINE.test(l));
  if (at < 0) return null;
  /* CMake 把原因写在下一行 */
  const next = /^CMake Error/.test(lines[at]) ? lines.slice(at + 1).find((l) => l.trim()) : null;
  return next ? `${lines[at].trim()} ${next.trim()}` : lines[at].trim();
}

const firstLine = (text) => String(text ?? '').split(/\r?\n/).find((l) => l.trim())?.trim() ?? null;

/** 第一条真正的报错；认不出报错行时退回第一行输出，什么都没输出则 null。 */
export function firstError(stdout, stderr) {
  return match(stderr) ?? match(stdout) ?? firstLine(stderr) ?? firstLine(stdout);
}

/** 子进程为什么算失败。 */
export function toolReason(r, exe) {
  if (r.timedOut) return `timed out after ${Math.round(r.timeoutMs / 1000)} s`;
  if (r.spawnError) return `cannot start ${exe}`;
  return r.signal ? `killed by ${r.signal}` : `exit ${r.code}`;
}

export function toolDetails(command, r) {
  const first = firstError(r.stdout, r.stderr);
  return {
    command, ...(first ? { firstError: first } : {}), stdout: r.stdout, stderr: r.stderr,
    ...(r.droppedBytes ? { droppedBytes: r.droppedBytes } : {}),
  };
}

export const withFirstError = (message, details) => (details.firstError ? `${message}: ${details.firstError}` : message);

/* 落盘内容：命令、首条报错、两路输出原文 */
function render(e) {
  const d = e.details;
  return [
    `${e.code}: ${e.message}`,
    ...(d.command ? [`command: ${d.command}`] : []),
    ...(d.firstError ? [`first error: ${d.firstError}`] : []),
    ...(d.droppedBytes ? [`note: the tool printed ${d.droppedBytes} more bytes after the in-memory limit; they are not below`] : []),
    ...['stderr', 'stdout', 'log'].filter((k) => d[k]).map((k) => `\n===== ${k} =====\n${d[k]}`),
    '',
  ].join('\n');
}

async function prune(dir) {
  for (const name of await fs.readdir(dir)) {
    const file = path.join(dir, name);
    const st = await fs.stat(file).catch(() => null);
    if (st && Date.now() - st.mtimeMs > KEEP_MS) await fs.rm(file, { force: true });
  }
}

/**
 * 外部工具的失败 → 完整输出写进 <ITERB_HOME>/logs/<时间>-<错误码>-<随机>.log，路径记进 details.logPath。
 * 写不进去（磁盘满、目录只读）不盖掉原来的失败：原因记进 details.logError，输出仍完整地在 details 里。
 * 命令行可能带 --build-property 里的口令，文件只给本用户读。
 */
export async function saveToolOutput(env, e) {
  const d = e instanceof IterError ? e.details : null;
  if (!d || d.logPath || !['stdout', 'stderr', 'log'].some((k) => typeof d[k] === 'string' && d[k])) return e;
  const dir = path.join(homeDir(env), 'logs');
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${e.code}-${randomBytes(3).toString('hex')}.log`);
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, render(e), { mode: 0o600 });
    d.logPath = file;
    await prune(dir);
  } catch (error) { if (!d.logPath) d.logError = error.message; }
  return e;
}
