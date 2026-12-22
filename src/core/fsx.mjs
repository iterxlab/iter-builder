/**
 * [INPUT]: 依赖 node:fs、node:path、node:os、node:crypto，./abort 的 throwIfAborted，./errors。
 * [OUTPUT]: 对外提供 exists、readJson、writeJsonAtomic、writeJsonCompactAtomic、writeFileAtomic、sha256File、sha256FileCached、sha256、walkFiles、rmrf、withLock（等锁可取消，超时抛 STORE_LOCK_BUSY，fix 可由调用方给出）、touch（修改时间置为现在，不存在或正被占用返回 false）、stagingPath、processAlive。
 * [POS]: core 的文件原语；原子写、跨进程锁（记持有者 pid/主机，持有进程消失即回收并清它的解包暂存）与确定性目录遍历，被 store/build 全部复用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash, hash as cryptoHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { throwIfAborted } from './abort.mjs';
import { EXIT, fail } from './errors.mjs';

export async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

export async function readJson(p, fallback) {
  try { return JSON.parse(await fs.readFile(p, 'utf8')); }
  catch (e) { if (fallback !== undefined && e.code === 'ENOENT') return fallback; throw e; }
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const TOUCH_IGNORE_CODES = new Set(['ENOENT', 'EPERM', 'EBUSY']);
let tmpSeq = 0;

/* 原子写：先写同目录临时文件再 rename，读者永远看不到半截内容 */
export async function writeFileAtomic(p, data) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${(++tmpSeq).toString(36)}.tmp`;
  await fs.writeFile(tmp, data);
  await renameRetry(tmp, p);
}

export function writeJsonAtomic(p, value) {
  return writeFileAtomic(p, `${JSON.stringify(value, null, 2)}\n`);
}

export function writeJsonCompactAtomic(p, value) {
  return writeFileAtomic(p, JSON.stringify(value));
}

/* Windows 上杀毒软件/索引器会短暂占用文件，rename 需要有界重试 */
export async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return await fs.rename(from, to); }
    catch (e) {
      if (i >= 20 || !RENAME_RETRY_CODES.has(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}

/**
 * 把文件或目录的修改时间置为现在（全局缓存的“最近使用”）。不存在、或此刻正被别的操作占用（Windows 上容量淘汰正在改名它：EPERM / EBUSY）
 * 返回 false——调用方按“现在不能用”处理（缓存未命中），不在没标记的情况下去读。
 */
export async function touch(p) {
  const now = new Date();
  return fs.utimes(p, now, now).then(() => true, (e) => { if (TOUCH_IGNORE_CODES.has(e.code)) return false; throw e; });
}

const HAS_ONE_SHOT_HASH = typeof cryptoHash === 'function';

export function sha256(data) {
  return HAS_ONE_SHOT_HASH ? cryptoHash('sha256', data, 'hex') : createHash('sha256').update(data).digest('hex');
}

const SMALL_HASH_BYTES = 512 * 1024;
const STREAM_HASH_CHUNK = 1024 * 1024;
const DIGEST_CACHE = new Map();
const DIGEST_CACHE_MAX = 16_384;

async function sha256LargeFile(p) {
  const fh = await fs.open(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(STREAM_HASH_CHUNK);
    const h = createHash('sha256');
    let pos = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, STREAM_HASH_CHUNK, pos);
      if (bytesRead === 0) break;
      h.update(bytesRead === STREAM_HASH_CHUNK ? buf : buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return h.digest('hex');
  } finally {
    await fh.close();
  }
}

export async function sha256File(p, knownStat = null) {
  const st = knownStat ?? await fs.stat(p);
  if (st.size <= SMALL_HASH_BYTES) return sha256(await fs.readFile(p));
  return sha256LargeFile(p);
}

/** 仅对落定（mtime/ctime 早于 settleMs）的文件按 (size, mtimeMs, ctimeMs) 进程级记忆 SHA-256，免同毫秒改写误命中。 */
export async function sha256FileCached(p, knownStat = null, settleMs = 1000) {
  const st = knownStat ?? await fs.stat(p);
  const stamp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  const settled = Math.max(st.mtimeMs, st.ctimeMs) < Date.now() - settleMs;
  if (settled) {
    const hit = DIGEST_CACHE.get(p);
    if (hit && hit.stamp === stamp) return hit.digest;
  }
  const digest = st.size <= SMALL_HASH_BYTES ? sha256(await fs.readFile(p)) : await sha256LargeFile(p);
  if (settled) {
    if (DIGEST_CACHE.size >= DIGEST_CACHE_MAX) DIGEST_CACHE.clear();
    DIGEST_CACHE.set(p, { stamp, digest });
  }
  return digest;
}

/**
 * 确定性递归遍历：按字节序排序，跳过点目录；并行遍历子目录并保持严格确定顺序，返回绝对路径。
 * @param {string} root
 * @param {{recursive?: boolean, skipDirs?: (name: string) => boolean}} [opts]
 */
export async function walkFiles(root, opts = {}) {
  const recursive = opts.recursive ?? true;
  const skipDirs = opts.skipDirs;
  async function visit(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return []; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const slots = [];
    let pending = null;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.name.charCodeAt(0) === 46 /* '.' */) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (recursive && (!skipDirs || !skipDirs(e.name))) {
          const idx = slots.length;
          slots.push(null);
          const p = visit(full).then((sub) => { slots[idx] = sub; });
          (pending ??= []).push(p);
        }
      } else if (e.isSymbolicLink()) {
        const idx = slots.length;
        slots.push(null);
        const name = e.name;
        const p = isDirectory(full).then((isDir) => {
          if (!isDir) { slots[idx] = full; return; }
          if (!recursive || skipDirs?.(name)) return;
          return visit(full).then((sub) => { slots[idx] = sub; });
        });
        (pending ??= []).push(p);
      } else {
        slots.push(full);
      }
    }
    if (!pending) return slots;
    await Promise.all(pending);
    const out = [];
    for (let i = 0; i < slots.length; i++) {
      const item = slots[i];
      if (item === null) continue;
      if (typeof item === 'string') out.push(item);
      else for (let j = 0; j < item.length; j++) out.push(item[j]);
    }
    return out;
  }
  return visit(root);
}

async function isDirectory(p) {
  try { return (await fs.stat(p)).isDirectory(); } catch { return false; }
}

export function rmrf(p) {
  return fs.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/* ------------------------------------------------------------------ *
 *  跨进程锁：mkdir 原子性；锁目录里记持有者 {pid, host, id}。
 *  同一主机上持有进程已不存在 = 锁可回收（顺带清掉它留下的解包暂存 <X>.extract-<pid>）；
 *  记不到持有者（旧版本留下的锁、或别的主机上的持有者）退回按年龄 staleMs 判断。
 *  回收本身用一个短命的 <锁>.reclaim 互斥，回收前重读持有者，避免把刚被别人重新拿到的锁删掉。
 * ------------------------------------------------------------------ */
const OWNER = 'owner.json';
const RECLAIM_STALE_MS = 10_000;
const POLL_MS = 200;

/** 解包暂存目录的唯一命名：<目标>.extract-<pid>；锁回收与 gc 都按它找死进程的残留。 */
export const stagingPath = (dest, pid = process.pid) => `${dest}.extract-${pid}`;

/* 进程是否还在：信号 0 只做存在性检查；EPERM = 在但不归我们管 */
export function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const lockHolder = (lockPath) => readJson(path.join(lockPath, OWNER), null).catch(() => null);
const ageOf = (p) => fs.stat(p).then((s) => Date.now() - s.mtimeMs, () => 0);

async function holderGone(lockPath, holder, staleMs) {
  if (holder?.host === os.hostname() && Number.isInteger(holder.pid)) return !processAlive(holder.pid);
  return (await ageOf(lockPath)) > staleMs;
}

/* 回收：在 .reclaim 互斥里重读持有者，仍是同一个已消失的持有者才删锁与它的暂存 */
async function reclaim(lockPath, holder) {
  const mutex = `${lockPath}.reclaim`;
  try { await fs.mkdir(mutex); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if ((await ageOf(mutex)) > RECLAIM_STALE_MS) await rmrf(mutex);
    return;
  }
  try {
    const again = await lockHolder(lockPath);
    if ((again?.id ?? null) !== (holder?.id ?? null)) return;
    if (holder?.pid !== undefined && lockPath.endsWith('.lock')) await rmrf(stagingPath(lockPath.slice(0, -'.lock'.length), holder.pid));
    await rmrf(lockPath);
  } finally { await rmrf(mutex); }
}

const LOCK_NOTE_MS = 60_000;
const holderName = (holder) => (holder ? `process ${holder.pid} on ${holder.host}` : 'another process');

const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

/**
 * @param {string} lockPath  约定为 <受保护目标>.lock
 * @param {() => Promise<T>} fn
 * @param {{staleMs?: number, waitMs?: number, signal?: AbortSignal, log?: object}} [o]
 *   持有者活着就一直等：它在干活（大工具链慢网下载、冷编译都可能超过任何猜的时长），进程没了锁当场回收；signal：等锁期间取消即抛 ABORTED。
 *   log：开始等和之后每分钟报一次在等谁，不干等。waitMs：只给“拿不到就跳过”的调用（gc 传 0），超过即抛 STORE_LOCK_BUSY
 */
export async function withLock(lockPath, fn, { staleMs = 30 * 60_000, waitMs = Infinity, signal, log } = {}) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const started = Date.now(); let nextNote = started;
  for (;;) {
    throwIfAborted(signal, `waiting for ${lockPath}`);
    try { await fs.mkdir(lockPath); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const holder = await lockHolder(lockPath);
    if (await holderGone(lockPath, holder, staleMs)) { await reclaim(lockPath, holder); continue; }
    if (Date.now() - started > waitMs) {
      throw fail('STORE_LOCK_BUSY', `${lockPath} is held by ${holderName(holder)}`, {
        exit: EXIT.ENV, details: { path: lockPath, pid: holder?.pid ?? null, host: holder?.host ?? null },
        fix: `wait for ${holderName(holder)} to finish, or stop it and retry`,
      });
    }
    if (Date.now() >= nextNote) {
      log?.info?.(`waiting for ${holderName(holder)} to finish with ${lockPath.replace(/\.lock$/, '')} (${Math.round((Date.now() - started) / 1000)} s)`);
      nextNote = Date.now() + LOCK_NOTE_MS;
    }
    await sleep(POLL_MS, signal);
  }
  try {
    await fs.writeFile(path.join(lockPath, OWNER), JSON.stringify({ pid: process.pid, host: os.hostname(), id: randomBytes(8).toString('hex') }));
    return await fn();
  } finally { await rmrf(lockPath); }
}
