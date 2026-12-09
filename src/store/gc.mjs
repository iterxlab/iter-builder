/**
 * [INPUT]: 依赖 core/config 的 dirs，core/errors 的 fail/EXIT，core/fsx 的 rmrf，./install 的 dependedTools，node:fs。
 * [OUTPUT]: 对外提供 collectGarbage(ctx, {all, scope}) → {freedBytes, removed[]}（scope: 'build' 只清编译缓存，见下）、trimCaches(ctx, {limit, now, writtenBy}) → {totalBytes, freedBytes, removed[]}（全局目标文件 + 依赖发现缓存 + 缺省位置的构建目录按最近最少使用淘汰到容量上限；
 *           writtenBy = 调用方缓存写入全部结束的时刻：同一进程里同一缓存与上限的淘汰正在进行、且在它之后才开始扫描时直接共用那一次的结果）、shouldTrimAfterBuild(ctx, compiledUnits, addedBytes?)（构建尾部节流门禁：无上限或距上次扫描未满 60s、上限未收紧且按单元+构建产物累计增量低于上限 85% 时跳过冗余全盘扫描）、
 *           buildDirLock(dir)（构建目录唯一的锁路径 <dir>.lock）、useBuildDir(env, dir) → release()（仿真运行期间读用 cache/builds/<键>：占用中不被淘汰或 gc 移走；别处的目录不管）、USE_GRACE_MS。
 * [POS]: store 的空间回收；清理可再生的缓存（构建目录、全局 core 缓存、目标文件缓存与依赖发现缓存、残留下载与已不存在进程留下的解包暂存——平台/工具与库存储里的都算）与被取代的工具版本，已装平台与已发布的库版本永不触碰。
 *        容量上限（cfg.cacheLimit，ITERB_CACHE_LIMIT / config.json 的 cacheLimit，缺省 2 GiB）：淘汰单位是缓存键目录（cache/objects 与 cache/discovery 下的 <xx>/<键>）与缺省位置的构建目录（cache/builds/<键>），
 *        读者与发布者先 core/fsx 的 touch（修改时间 = 最近使用），淘汰从最久未用的开始，USE_GRACE_MS 之内用过的不动；先改名到 .evict-* 再核对修改时间，
 *        改名前一刻被用过的还原，正被打开的（Windows 上改名失败）跳过；构建目录的唯一互斥是 <键>.lock（buildDirLock）：构建整次持有，淘汰不等待地拿、拿不到就跳过，
 *        仿真读用在同一把锁下登记占用标记，构建中与占用中的目录多久都不动。
 *        scope: 'build'（宿主的“清理编译缓存”）：只动 cache/builds、cache/objects、cache/discovery——不看容量上限与最近使用，全部清掉，
 *        但构建目录照旧不等待地拿 <键>.lock、跳过构建中与仿真占用中的，键目录照旧先改名再核对修改时间（改名前一刻被用到的还原）；
 *        不碰 downloads/、packages/、libraries/、被取代的工具与解包暂存（它们可能属于正在进行的安装，下载只有各自的 <文件>.lock，没有整体互斥）。
 *        cache/core 也不动：core 条目的读者（build/core restore）不 touch、逐个文件复制，读到一半被改名会让那次构建失败，没有“按未命中照常编译”的保证。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dirs } from '../core/config.mjs';
import { EXIT, fail } from '../core/errors.mjs';
import { processAlive, rmrf, touch, withLock, writeFileAtomic } from '../core/fsx.mjs';
import { dependedTools } from './install.mjs';

const SCAN_CONCURRENCY = 64;
const SIZE_INDEX_VERSION = 1;
const SIZE_INDEX_FILE = 'gc-sizes.json';
const HEX32_DIR = /^[0-9a-f]{32}$/;
const HEX32_JSON = /^[0-9a-f]{32}\.json$/;
const TRIM_COOLDOWN_MS = 60_000;
const DIR_SETTLE_MS = 1000;
const UNIT_BUDGET_BYTES = 4 * 1024 * 1024;
const sizeIndexes = new Map(); // resolved cacheDir -> { loaded: Promise|true, dirty: boolean, entries: Object }
const lastTrims = new Map(); // resolved cacheDir -> { totalBytes: number, at: number, limit: number, addedBytes: number }

async function getSizeIndex(cacheDir) {
  const root = path.resolve(cacheDir);
  let state = sizeIndexes.get(root);
  if (!state) {
    state = { loaded: null, dirty: false, entries: Object.create(null), file: path.join(root, SIZE_INDEX_FILE) };
    state.loaded = fs.readFile(state.file, 'utf8').then((txt) => {
      const data = JSON.parse(txt);
      if (data && data.v === SIZE_INDEX_VERSION && data.entries && typeof data.entries === 'object') {
        Object.assign(state.entries, data.entries);
      }
    }, () => {}).finally(() => { state.loaded = true; });
    sizeIndexes.set(root, state);
  }
  if (state.loaded !== true) await state.loaded;
  return state;
}

async function flushSizeIndex(state) {
  if (!state.dirty) return;
  state.dirty = false;
  try {
    await writeFileAtomic(state.file, JSON.stringify({ v: SIZE_INDEX_VERSION, entries: state.entries }));
  } catch { /* 只读或目录尚不存在时静默跳过 */ }
}

/** 构建编译单元后是否需要立即执行全盘淘汰扫描（limit <= 0 或 60s 内已扫、上限未收紧且单元与构建产物保守增量远低于 limit 时跳过）。 */
export function shouldTrimAfterBuild(ctx, compiledUnits, addedBytes = 0) {
  const limit = ctx.cfg.cacheLimit;
  if (!limit || compiledUnits <= 0) return false;
  const root = path.resolve(dirs(ctx.env).cache);
  const prev = lastTrims.get(root);
  if (!prev) return true;
  if (!prev.limit || limit < prev.limit) return true;
  if (Date.now() - prev.at >= TRIM_COOLDOWN_MS) return true;
  prev.addedBytes += compiledUnits * UNIT_BUDGET_BYTES + (addedBytes > 0 ? addedBytes : 0);
  return prev.totalBytes + prev.addedBytes >= limit * 0.85;
}

async function mapLimit(items, limit, fn) {
  if (!items.length) return [];
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function sizeOfDir(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  if (!entries.length) return 0;
  const sizes = await Promise.all(entries.map((e) => {
    const child = path.join(dir, e.name);
    return e.isDirectory() ? sizeOfDir(child) : fs.lstat(child).then((st) => st.size, () => 0);
  }));
  let total = 0;
  for (const s of sizes) total += s;
  return total;
}

async function sizeOf(p) {
  const st = await fs.lstat(p).catch(() => null);
  if (!st) return 0;
  if (!st.isDirectory()) return st.size;
  return sizeOfDir(p);
}

/* 解包中断留下的 <dir>.extract-<pid> 暂存：只收已不存在的进程留下的，正在解包的进程的暂存不动 */
async function staleStaging(root, depth = 4) {
  if (depth < 0) return [];
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const out = [];
  const subdirs = [];
  for (const e of entries) {
    const p = path.join(root, e.name);
    const staging = /\.extract-(\d+)$/.exec(e.name);
    if (staging) { if (!processAlive(Number(staging[1]))) out.push(p); }
    else if (e.isDirectory()) subdirs.push(p);
  }
  if (subdirs.length && depth > 0) {
    const nested = await mapLimit(subdirs, SCAN_CONCURRENCY, (p) => staleStaging(p, depth - 1));
    for (const list of nested) out.push(...list);
  }
  return out;
}

/* 被取代的工具版本：已装平台依赖同名工具、却没有一个依赖这个版本（如删掉 esp32@3.3.12 后留下的 esp32-libs/3.3.12）。
 * 只看自家根；没有任何平台依赖的工具（仿真引擎、按名引用的工具）一律不动 */
async function supersededTools(ctx, root) {
  const deps = await dependedTools(ctx); const out = [];
  for (const packager of await fs.readdir(root).catch(() => [])) {
    for (const name of await fs.readdir(path.join(root, packager, 'tools')).catch(() => [])) {
      const wanted = deps.get(`${packager}:${name}`);
      if (!wanted) continue;
      for (const v of await fs.readdir(path.join(root, packager, 'tools', name)).catch(() => [])) if (!wanted.has(v)) out.push(path.join(root, packager, 'tools', name, v));
    }
  }
  return out;
}

async function removeTargets(targets) {
  if (!targets.length) return 0;
  const sizes = await mapLimit(targets, SCAN_CONCURRENCY, async (t) => {
    const bytes = await sizeOf(t);
    await rmrf(t);
    return bytes;
  });
  let total = 0;
  for (const s of sizes) total += s;
  return total;
}

async function evictMany(units, evictFn) {
  if (!units.length) return { freedBytes: 0, removed: [] };
  const flags = await mapLimit(units, SCAN_CONCURRENCY, evictFn);
  let freedBytes = 0;
  const removed = [];
  for (let i = 0; i < units.length; i++) {
    if (!flags[i]) continue;
    freedBytes += units[i].size;
    removed.push(units[i].dir);
  }
  return { freedBytes, removed };
}

/** 默认清构建目录（正在用的除外）与残留，并把全局缓存淘汰到容量上限；--all 额外清全局 core 缓存、目标文件缓存、依赖发现缓存与下载缓存；
 *  scope: 'build' 只清编译缓存（clearBuildCaches）。 */
export async function collectGarbage(ctx, { all = false, scope } = {}) {
  if (scope !== undefined && scope !== 'build') throw fail('USAGE', `unknown gc scope "${scope}"`, { exit: EXIT.USAGE, fix: "use scope 'build' (iterb gc --build), or no scope" });
  if (scope === 'build') {
    if (all) throw fail('USAGE', "gc scope 'build' cannot be combined with all", { exit: EXIT.USAGE, fix: 'use iterb gc --build or iterb gc --all, not both' });
    return clearBuildCaches(ctx);
  }
  const d = dirs(ctx.env);
  const [pkgStaging, libStaging, tools, evictions, markers] = await Promise.all([
    staleStaging(d.packages),
    staleStaging(d.libraries, 2),
    supersededTools(ctx, d.packages),
    staleEvictions(d.cache),
    staleUseMarkers(d.cache),
  ]);
  const targets = [...pkgStaging, ...libStaging, ...tools];
  if (all) {
    targets.push(path.join(d.cache, 'core'), path.join(d.cache, 'search-index'), ...LRU_CACHES.map((c) => path.join(d.cache, c)), d.downloads);
    const cacheRoot = path.resolve(d.cache);
    sizeIndexes.delete(cacheRoot);
    lastTrims.delete(cacheRoot);
    await rmrf(path.join(d.cache, SIZE_INDEX_FILE)).catch(() => {});
  }
  targets.push(...evictions, ...markers);
  const [targetFreed, staleLocks, builds] = await Promise.all([
    removeTargets(targets),
    releaseStaleBuildLocks(d.cache),
    buildDirs(d.cache),
  ]);
  /* 构建目录：gc 显式清理，不看最近使用；正在构建（持有 <buildDir>.lock）或被仿真占用的不动 */
  const evictedBuilds = await evictMany(builds, (u) => evictBuild(u, { anyAge: true }));
  const freedBytes = targetFreed + evictedBuilds.freedBytes;
  const removed = [...targets, ...staleLocks, ...evictedBuilds.removed];
  const trimmed = all ? null : await trimCaches(ctx);
  return { freedBytes: freedBytes + (trimmed?.freedBytes ?? 0), removed: [...removed, ...(trimmed?.removed ?? [])] };
}

/**
 * 只清编译缓存：cache/builds 下全部未占用的构建目录（拿 <键>.lock 不等待，构建中、仿真占用中的跳过）与 cache/objects、cache/discovery 的全部键目录
 * （先改名再核对修改时间，Windows 上正被打开的跳过）；连带收走死进程留下的 .evict-*、占用标记与目录已不在的锁。不看容量上限与最近使用。
 * 不碰 downloads/、packages/、libraries/、cache/core 与被取代的工具（见文件头）。
 */
async function clearBuildCaches(ctx) {
  const d = dirs(ctx.env);
  const cacheRoot = path.resolve(d.cache);
  sizeIndexes.delete(cacheRoot);
  lastTrims.delete(cacheRoot);
  await rmrf(path.join(d.cache, SIZE_INDEX_FILE)).catch(() => {});
  const [evictions, markers] = await Promise.all([staleEvictions(d.cache), staleUseMarkers(d.cache)]);
  const leftovers = [...evictions, ...markers];
  const [leftoverFreed, staleLocks, builds, ...keyGroups] = await Promise.all([
    removeTargets(leftovers),
    releaseStaleBuildLocks(d.cache),
    buildDirs(d.cache),
    ...LRU_CACHES.map((c) => keyDirs(path.join(d.cache, c))),
  ]);
  const keys = keyGroups.flat();
  const [evictedBuilds, evictedKeys] = await Promise.all([
    evictMany(builds, (u) => evictBuild(u, { anyAge: true })),
    evictMany(keys, evictKey),
  ]);
  return {
    freedBytes: leftoverFreed + evictedBuilds.freedBytes + evictedKeys.freedBytes,
    removed: [...leftovers, ...staleLocks, ...evictedBuilds.removed, ...evictedKeys.removed],
  };
}

/* ------------------------------------------------------------------ *
 *  全局缓存的容量上限：目标文件缓存、依赖发现缓存与缺省位置的构建目录（cache/builds/<键>）合计，按最近最少使用淘汰。
 *  - 单位是缓存键目录（同一编译单元 / 同一源文件的全部条目；构建目录则是整个 <键> 目录），它的修改时间就是最近使用时间：
 *    查缓存（objcache.lookup、discover 的全局查找）与发布条目之前都先 touch（core/fsx）；构建与仿真占用构建目录时（useBuildDir）开始与结束各 touch 一次；
 *  - 构建目录按 sketch 路径分键：临时目录里的 sketch 每次都是新键，不计入上限就只增不减；
 *    每个构建目录只有一把锁 <键>.lock（buildDirLock）：构建整次持有它；淘汰与 gc 不等待地拿它（拿不到 = 正在构建，跳过），
 *    在锁内核对仿真占用标记（同级的 .use-<键>-<pid>-*，进程还在）与修改时间后才改名；仿真运行在同一把锁下登记标记。
 *    所以一个构建目录要么在构建 / 占用开始前已被移走（构建从空目录开始），要么整个构建 / 占用期间都在；
 *  - 合计超过上限时从最久未用的键目录删起，删到不超过为止；USE_GRACE_MS 之内用过的不删（本次构建刚用的、别的构建正在读或发布的），
 *    所以合计可以暂时超出上限；
 *  - 删除先把键目录改名为同级的 .evict-<pid>-<随机>（读者与发布者都不看点开头的名字），再看修改时间：改名前一刻被 touch 过就改回去；
 *    Windows 上有文件正被打开时改名失败，跳过。之后才整目录删除。改名后才来的读者找不到这个键，按未命中照常编译。
 * ------------------------------------------------------------------ */
const LRU_CACHES = ['objects', 'discovery'];
const BUILDS = 'builds';
/** 构建目录的锁：build / buildCmake 整次构建持有（同一目录的并行构建排队），容量淘汰与 gc 移走目录、仿真运行登记占用也都在它下面——一个目录只有这一把锁 */
export const buildDirLock = (dir) => `${path.resolve(dir)}.lock`;
/* 构建目录旁的非目录项：锁 <键>.lock（及回收互斥 <键>.lock.reclaim）不是构建目录 */
const LOCK_NAME = /\.lock(?:\.reclaim)?$/;
/* 占用标记：cache/builds/.use-<键>-<pid>-<随机>（点开头：不是构建目录，也不进淘汰扫描） */
const USE_MARKER = /^\.use-(.+)-(\d+)-[0-9a-f]+$/;
/** 最近这么久之内用过的键目录不淘汰：远长于一次查找 / 发布本身（毫秒级），覆盖时钟与文件系统时间戳粒度 */
export const USE_GRACE_MS = 10 * 60 * 1000;

async function keyDirs(root, cacheName = null, idx = null, seenKeys = null, wallNow = Date.now()) {
  const shards = (await fs.readdir(root).catch(() => [])).filter((s) => !s.startsWith('.'));
  if (!shards.length) return [];
  const isObjects = cacheName === 'objects';
  const entryRe = isObjects ? HEX32_DIR : HEX32_JSON;
  const settleCutoff = wallNow - DIR_SETTLE_MS;
  const perShard = await mapLimit(shards, SCAN_CONCURRENCY, async (shard) => {
    const shardDir = path.join(root, shard);
    const keys = (await fs.readdir(shardDir).catch(() => [])).filter((k) => !k.startsWith('.'));
    if (!keys.length) return [];
    const list = await Promise.all(keys.map(async (key) => {
      const dir = path.join(shardDir, key);
      const st = await fs.stat(dir).catch(() => null);
      if (!st?.isDirectory()) return null;
      const rel = idx && cacheName ? `${cacheName}/${shard}/${key}` : null;
      if (rel) seenKeys?.add(rel);
      const cached = rel ? idx.entries[rel] : null;
      const settled = Math.max(st.mtimeMs, st.ctimeMs) < settleCutoff;
      /* 内容寻址条目（32位 hex）发布后不可变：键目录已落定（>1s）且 mtime+ctime 未变时 1 次 stat 直出，免递归 readdir/lstat */
      if (settled && cached && cached.m === st.mtimeMs && cached.c === st.ctimeMs) {
        return { dir, used: st.mtimeMs, size: cached.s, rel };
      }
      if (!rel) return { dir, used: st.mtimeMs, size: await sizeOfDir(dir) };
      const children = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      if (!children.length) {
        if (cached) { delete idx.entries[rel]; idx.dirty = true; }
        return { dir, used: st.mtimeMs, size: 0, rel };
      }
      let allContentAddressed = true;
      const prevEntries = cached?.e;
      const nextEntries = Object.create(null);
      let total = 0;
      let pending = null;
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        const name = ch.name;
        const okHex = entryRe.test(name) && (isObjects ? ch.isDirectory() : ch.isFile());
        if (!okHex) allContentAddressed = false;
        if (okHex && prevEntries && prevEntries[name] !== undefined) {
          const sz = prevEntries[name];
          nextEntries[name] = sz;
          total += sz;
        } else {
          const childPath = path.join(dir, name);
          const p = (ch.isDirectory() ? sizeOfDir(childPath) : fs.lstat(childPath).then((s) => s.size, () => 0)).then((sz) => {
            if (okHex) nextEntries[name] = sz;
            total += sz;
          });
          (pending ??= []).push(p);
        }
      }
      if (pending) await Promise.all(pending);
      if (allContentAddressed && settled) {
        idx.entries[rel] = { m: st.mtimeMs, c: st.ctimeMs, s: total, e: nextEntries };
        idx.dirty = true;
      } else if (cached && (!allContentAddressed || (cached.m === st.mtimeMs && cached.c === st.ctimeMs))) {
        delete idx.entries[rel];
        idx.dirty = true;
      }
      return { dir, used: st.mtimeMs, size: total, rel };
    }));
    return list.filter(Boolean);
  });
  return perShard.flat();
}

/* 改名到 .evict-* 之后再核对：改名前被 touch 过（正在用）就改回 */
async function evictKey({ dir, used }) {
  const trash = path.join(path.dirname(dir), `.evict-${process.pid}-${randomBytes(4).toString('hex')}`);
  try { await fs.rename(dir, trash); } catch { return false; } // 正被打开（Windows）、已被别的构建删掉或改名
  const st = await fs.stat(trash).catch(() => null);
  if (st && st.mtimeMs !== used) {
    await fs.rename(trash, dir).catch(() => {}); // 还原失败（同名键目录已被重新建出）：留给 staleEvictions 收走
    return false;
  }
  await rmrf(trash);
  return true;
}

/* 缺省位置的构建目录：cache/builds 下每个 <键> 目录一个单位 */
async function buildDirs(cache) {
  const root = path.join(cache, BUILDS);
  const keys = (await fs.readdir(root).catch(() => [])).filter((k) => !k.startsWith('.') && !LOCK_NAME.test(k));
  const list = await mapLimit(keys, SCAN_CONCURRENCY, async (key) => {
    const dir = path.join(root, key);
    const st = await fs.stat(dir).catch(() => null);
    if (!st?.isDirectory()) return null;
    return { dir, used: st.mtimeMs, size: await sizeOfDir(dir), build: true };
  });
  return list.filter(Boolean);
}

/* 构建目录正被占用：有进程还在的 .use-<键>-<pid>-* 标记 */
async function buildInUse(root, key) {
  for (const name of await fs.readdir(root).catch(() => [])) {
    const m = USE_MARKER.exec(name);
    if (m && m[1] === key && processAlive(Number(m[2]))) return true;
  }
  return false;
}

/* 淘汰一个构建目录：拿这个目录的锁（不等：正在构建的持有它，跳过），锁内核对“没有仿真占用、扫描之后没被用过”（anyAge：gc 显式清理，不看修改时间）再改名，锁外删除。
 * 持有者进程已不在的锁由 withLock 当场回收 */
async function evictBuild({ dir, used }, { anyAge = false } = {}) {
  const root = path.dirname(dir);
  const trash = path.join(root, `.evict-${process.pid}-${randomBytes(4).toString('hex')}`);
  const moved = await withLock(buildDirLock(dir), async () => {
    if (await buildInUse(root, path.basename(dir))) return false;
    const st = await fs.stat(dir).catch(() => null);
    if (!st || (!anyAge && st.mtimeMs !== used)) return false;
    return fs.rename(dir, trash).then(() => true, () => false); // 有文件正被打开（Windows）：跳过
  }, { waitMs: 0 }).catch((e) => { if (e.code === 'STORE_LOCK_BUSY') return false; throw e; }); // 正在构建：这个目录这次不淘汰
  if (moved) await rmrf(trash);
  return moved;
}

/**
 * 读用一个构建目录（仿真运行读固件期间；构建本身持有目录锁，不用这个）：只管缺省位置 cache/builds/<键>（别处的目录由调用方自己管理，返回空操作）。
 * 在目录锁下留一个占用标记（与正在进行的构建只在登记这一刻互斥，读用期间同一目录照常可以重建），占用期间容量淘汰与 gc 都不动它；
 * 开始与结束各 touch 一次（最近使用 = 结束时刻，之后 USE_GRACE_MS 内也不淘汰）。
 * @returns {Promise<() => Promise<void>>} 结束占用
 */
export async function useBuildDir(env, dir, { signal } = {}) {
  const root = path.join(dirs(env).cache, BUILDS);
  const abs = path.resolve(dir);
  if (path.dirname(abs) !== path.resolve(root)) return async () => {};
  const marker = path.join(root, `.use-${path.basename(abs)}-${process.pid}-${randomBytes(4).toString('hex')}`);
  await withLock(buildDirLock(abs), async () => {
    await fs.writeFile(marker, '');
    await touch(abs);
  }, { signal, waitMs: 60 * 60_000, fix: `another iterb is building into ${abs}; wait for it, or stop it and retry` });
  return async () => { await touch(abs); await rmrf(marker); };
}

/** 构建目录已不在、持有者进程也已不在的锁 <键>.lock（构建中途被杀；目录还在的由淘汰 / 下一个构建拿锁时回收）。
 *  不直接删锁目录：经 withLock 不等待地拿一次——它在 .reclaim 互斥里核对持有者确已不在才回收，再拿到、释放（删除）；
 *  这期间被别的进程重新拿到的锁（持有者活着）拿不到，原样留下 */
async function releaseStaleBuildLocks(cache) {
  const root = path.join(cache, BUILDS); const out = [];
  for (const name of await fs.readdir(root).catch(() => [])) {
    if (!name.endsWith('.lock')) continue;
    const dir = path.join(root, name.slice(0, -'.lock'.length));
    if (await fs.stat(dir).then(() => true, () => false)) continue;
    /* 只碰记得到持有者、持有者在本机且已不在的：刚 mkdir 还没写 owner.json 的锁正被拿着 */
    const owner = await fs.readFile(path.join(root, name, 'owner.json'), 'utf8').then(JSON.parse, () => null);
    if (owner?.host !== os.hostname() || !Number.isInteger(owner.pid) || processAlive(owner.pid)) continue;
    const released = await withLock(buildDirLock(dir), async () => true, { waitMs: 0 })
      .catch((e) => { if (e.code === 'STORE_LOCK_BUSY') return false; throw e; });
    if (released) out.push(path.join(root, name));
  }
  return out;
}

/** 已不存在的进程留下的占用标记 */
async function staleUseMarkers(cache) {
  const root = path.join(cache, BUILDS); const out = [];
  for (const name of await fs.readdir(root).catch(() => [])) {
    const m = USE_MARKER.exec(name);
    if (m && !processAlive(Number(m[2]))) out.push(path.join(root, name));
  }
  return out;
}

/** 淘汰中断留下的 .evict-*（进程已不存在的） */
async function staleEvictions(cache) {
  const [buildNames, ...cacheLists] = await Promise.all([
    fs.readdir(path.join(cache, BUILDS)).catch(() => []),
    ...LRU_CACHES.map(async (c) => {
      const cRoot = path.join(cache, c);
      const shards = await fs.readdir(cRoot).catch(() => []);
      const hits = await mapLimit(shards, SCAN_CONCURRENCY, async (shard) => {
        const names = await fs.readdir(path.join(cRoot, shard)).catch(() => []);
        const found = [];
        for (const name of names) {
          const m = /^\.evict-(\d+)-/.exec(name);
          if (m && !processAlive(Number(m[1]))) found.push(path.join(cRoot, shard, name));
        }
        return found;
      });
      return hits.flat();
    }),
  ]);
  const out = [];
  for (const name of buildNames) {
    const m = /^\.evict-(\d+)-/.exec(name);
    if (m && !processAlive(Number(m[1]))) out.push(path.join(cache, BUILDS, name));
  }
  for (const list of cacheLists) out.push(...list);
  return out;
}

/**
 * 全局目标文件 + 依赖发现缓存 + 缺省位置的构建目录淘汰到容量上限（limit 缺省 ctx.cfg.cacheLimit；0 = 不设上限）。
 * @returns {Promise<{totalBytes: number, freedBytes: number, removed: string[]}>} totalBytes：淘汰之后的合计
 */
export async function trimCaches(ctx, { limit = ctx.cfg.cacheLimit, now = Date.now(), writtenBy } = {}) {
  const d = dirs(ctx.env);
  /* 同一进程里并行的构建（设备版与仿真版）几乎同时编完、各自调用：同一缓存、同一上限的淘汰正在进行，且它在调用方的缓存写入全部结束（writtenBy）之后才开始扫描，
   * 它看见的就是调用方自己扫描会看见的全部条目，加入它而不再整棵缓存再扫一遍（大缓存一次扫描十几秒，并行两次互相抢磁盘）。没给 writtenBy 的调用（gc 命令、单测）总是自己做 */
  const id = `${path.resolve(d.cache)}\n${limit}`;
  const running = trimming.get(id);
  if (running && writtenBy !== undefined && running.started >= writtenBy) return running.result;
  const job = { started: Date.now(), result: trimOnce(d, limit, now) };
  trimming.set(id, job);
  try { return await job.result; } finally { if (trimming.get(id) === job) trimming.delete(id); }
}

/* 进程内正在进行的淘汰：缓存目录 + 上限 → {started（开始扫描的时刻）, result} */
const trimming = new Map();

async function trimOnce(d, limit, now) {
  const cacheRoot = path.resolve(d.cache);
  const idx = await getSizeIndex(d.cache);
  const seenKeys = new Set();
  const wallNow = Date.now();
  const units = (await Promise.all([
    ...LRU_CACHES.map((c) => keyDirs(path.join(d.cache, c), c, idx, seenKeys, wallNow)),
    buildDirs(d.cache),
  ])).flat();
  for (const k in idx.entries) {
    if (!seenKeys.has(k)) { delete idx.entries[k]; idx.dirty = true; }
  }
  let total = 0;
  for (let i = 0; i < units.length; i++) total += units[i].size;
  const removed = []; let freedBytes = 0;
  if (!limit || total <= limit) {
    await flushSizeIndex(idx);
    lastTrims.set(cacheRoot, { totalBytes: total, at: Date.now(), limit, addedBytes: 0 });
    return { totalBytes: total, freedBytes, removed };
  }
  units.sort((a, b) => a.used - b.used);
  let cursor = 0;
  while (total > limit && cursor < units.length) {
    if (now - units[cursor].used < USE_GRACE_MS) break; // 之后的都更新：都在宽限期内
    /* 按 LRU 顺序精确圈出刚好把 total 压回 limit 以内的最旧一批并发淘汰，不多删一个条目 */
    const batch = [];
    let projected = total;
    while (projected > limit && cursor < units.length) {
      const u = units[cursor];
      if (now - u.used < USE_GRACE_MS) break;
      batch.push(u);
      projected -= u.size;
      cursor++;
    }
    if (!batch.length) break;
    const evicted = await evictMany(batch, (u) => (u.build ? evictBuild(u) : evictKey(u)));
    total -= evicted.freedBytes;
    freedBytes += evicted.freedBytes;
    removed.push(...evicted.removed);
    if (evicted.removed.length) {
      const gone = new Set(evicted.removed);
      for (let i = 0; i < batch.length; i++) {
        if (batch[i].rel && gone.has(batch[i].dir)) { delete idx.entries[batch[i].rel]; idx.dirty = true; }
      }
    }
  }
  await flushSizeIndex(idx);
  lastTrims.set(cacheRoot, { totalBytes: total, at: Date.now(), limit, addedBytes: 0 });
  return { totalBytes: total, freedBytes, removed };
}
