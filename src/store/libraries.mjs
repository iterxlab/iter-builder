/**
 * [INPUT]: 依赖全局 fetch、node:zlib，./download、./extract，./indexes 的 compareVersions，core/abort、core/net（重试/空闲超时/错误诊断）、core/config、core/fsx（withLock、renameRetry）。
 * [OUTPUT]: 对外提供 libraryCommand(ctx, args, opts)（search/install/list/update）、updateLibraryIndex(ctx)、installLibrary（含版本约束 >= ^ ~ 与依赖闭包；dependencies:false 只装这一个；给定有效 archive 与精确版本时跳过 5 MB 库索引直接校验下载）、
 *           searchLibraries、satisfiesVersion、libraryIndexVersion（版本 → Arduino 库索引规范形）、parseLibraryPins（锁 → [{name, version}]）、
 *           storeLibraries(ctx)（库存储里全部已发布版本，顺带迁移旧的平铺安装）、storeView(entries, pins)（构建可见的存储库：给了锁只有锁定版本，否则每个库名的最高版本）。
 * [POS]: store 的库管理层；Arduino 官方 library_index（5 MB gzip，流式进度读取 + 45 s 空闲超时 / 5 分钟硬上限 + 3 次重试 + 同 ctx 并发去重，压缩为按名索引的精简缓存；配了 ITERB_MIRRORS 先取团队镜像里的同名缓存快照；所有失败统一结构化为 INDEX_UNAVAILABLE 或 ABORTED）。
 *        库存储按版本分目录、发布后不可变（同 pnpm / Nix）：ITERB_HOME/libraries/<Name>/<规范版本>/。
 *        安装 = 每个 名称+版本 一把锁（先到者装，后到者等锁后直接复用）→ 解包到暂存目录 → rename 发布；已发布的版本永不替换。
 *        旧版平铺安装 libraries/<Name>/（library.properties 在名称目录下）按其 library.properties 版本确定性地搬进 <Name>/<规范版本>/，不需要联网。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { abortError, anySignal, throwIfAborted } from '../core/abort.mjs';
import { dirs } from '../core/config.mjs';
import { fail, EXIT } from '../core/errors.mjs';
import { exists, readJson, renameRetry, rmrf, withLock, writeJsonAtomic } from '../core/fsx.mjs';
import { teamMirrors } from '../core/mirror.mjs';
import { createStallController, formatFetchError, isRetryableHttpStatus, positiveMs, raceAbort, readResponseBytes, retryBaseMs, sleepAbortable } from '../core/net.mjs';
import { parseProperties } from '../arduino/properties.mjs';
import { download } from './download.mjs';
import { extractArchive } from './extract.mjs';
import { compareVersions } from './indexes.mjs';

const LIB_INDEX = 'https://downloads.arduino.cc/libraries/library_index.json.gz';
const LIB_INDEX_STALL_MS = 45_000;
const LIB_INDEX_HARD_MS = 5 * 60_000;
const LIB_INDEX_ATTEMPTS = 3;
const SNAPSHOT_TIMEOUT_MS = 60_000;
const indexFile = (env) => path.join(dirs(env).indexes, 'libraries.json');
const folderName = (name) => {
  const folder = name.replace(/[^A-Za-z0-9._-]/g, '_');
  return folder === '.' || folder === '..' ? `_${folder.length}_dots` : folder;
};

/* ------------------------------------------------------------------ *
 *  版本等同：Arduino 库索引按宽松 semver 解析 library.properties 的 version，规范成 MAJOR.MINOR.PATCH 登记
 *  （缺的次版本/修订号补 0，预发布与构建元数据原样保留；Bounce2 的 library.properties 写 2.71，索引登记 2.71.0）。
 *  不符合宽松 semver 数字核心的版本原样返回，只与完全相同的字符串相等。与宿主库版本规范化规则一致。
 * ------------------------------------------------------------------ */
const LIB_VER_RE = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?((?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const CONSTRAINT_SPLIT = /[\s,]+/;
const CONSTRAINT_PART = /^(>=|<=|>|<|=|\^|~)?\s*v?(.+)$/;

export function libraryIndexVersion(version) {
  const trimmed = String(version ?? '').trim();
  const m = LIB_VER_RE.exec(trimmed);
  if (!m) return trimmed;
  const [, major, minor = '0', patch = '0', suffix = ''] = m;
  return `${major}.${minor}.${patch}${suffix}`;
}

/* 版本目录名：规范版本（文件系统不接受的字符换成 _；没有版本的旧安装记为 0.0.0） */
const versionFolder = (version) => folderName(libraryIndexVersion(version) || '0.0.0');
/** 库名等同：不分大小写，文件系统不接受的字符按名称目录的写法折叠 */
export const sameLibraryName = (a, b) => folderName(String(a)).toLowerCase() === folderName(String(b)).toLowerCase();
const sameName = sameLibraryName;
/* 存储根与名称目录里不是库的条目：锁、回收互斥、解包暂存、迁移暂存 */
const AUX = /\.(lock|reclaim|extract-\d+|migrate-\d+)$/;

/* 团队镜像里 `iterb mirror export` 导出的精简缓存快照（indexes/libraries.json，与本机缓存同形） */
async function libraryIndexSnapshot(ctx, failed) {
  const fetchImpl = ctx.fetch ?? globalThis.fetch;
  const timeoutMs = positiveMs(ctx.env?.ITERB_INDEX_TIMEOUT_MS, SNAPSHOT_TIMEOUT_MS);
  for (const base of teamMirrors(ctx.env)) {
    throwIfAborted(ctx.signal, 'download Arduino library index');
    const url = `${base}/indexes/libraries.json`;
    try {
      const res = await fetchImpl(url, { signal: anySignal([ctx.signal, AbortSignal.timeout(timeoutMs)]), redirect: 'follow' });
      if (!res.ok) {
        failed.push({ url, error: `HTTP ${res.status}` });
        continue;
      }
      const snapshot = await res.json();
      if (snapshot?.byName && typeof snapshot.byName === 'object') return snapshot.byName;
      failed.push({ url, error: 'invalid library index snapshot (missing byName)' });
    } catch (e) {
      if (ctx.signal?.aborted) throw abortError(ctx.signal, 'download Arduino library index');
      failed.push({ url, error: formatFetchError(e, 'library index snapshot', ctx.signal) });
    }
  }
  return null;
}

export async function updateLibraryIndex(ctx) {
  throwIfAborted(ctx.signal, 'download Arduino library index');
  const failed = [];
  const mirrored = await libraryIndexSnapshot(ctx, failed);
  if (mirrored) {
    await writeJsonAtomic(indexFile(ctx.env), { fetchedAt: new Date().toISOString(), byName: mirrored });
    ctx._libraryIndex = mirrored;
    return Object.keys(mirrored).length;
  }
  ctx.log?.step?.('download Arduino library index');
  const fetchImpl = ctx.fetch ?? globalThis.fetch;
  const stallMs = positiveMs(ctx.env?.ITERB_LIBRARY_INDEX_STALL_MS, LIB_INDEX_STALL_MS);
  const hardMs = positiveMs(ctx.env?.ITERB_LIBRARY_INDEX_TIMEOUT_MS, LIB_INDEX_HARD_MS);
  const baseDelay = retryBaseMs(ctx.env);

  let byName = null;
  for (let attempt = 1; attempt <= LIB_INDEX_ATTEMPTS; attempt++) {
    throwIfAborted(ctx.signal, 'download Arduino library index');
    const ctrl = createStallController(ctx.signal, { stallMs, hardMs });
    let reportedProgress = false;
    try {
      const res = await raceAbort(fetchImpl(LIB_INDEX, { signal: ctrl.signal, redirect: 'follow' }), ctrl.signal);
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.httpStatus = res.status;
        throw err;
      }
      ctrl.touch();
      const bytes = await readResponseBytes(res, {
        ctrl,
        onProgress: (got, total) => {
          reportedProgress = true;
          ctx.log?.progress?.('library_index.json.gz', got, total);
        },
      });
      if (reportedProgress) ctx.log?.done?.();
      const raw = JSON.parse(zlib.gunzipSync(bytes).toString('utf8'));
      if (!Array.isArray(raw?.libraries)) throw new Error('invalid library index (missing libraries[])');
      const parsed = {};
      for (const l of raw.libraries) {
        if (!l?.name) continue;
        (parsed[l.name] ??= []).push({
          version: l.version, url: l.url, fileName: l.archiveFileName, checksum: l.checksum, size: l.size,
          sentence: l.sentence, architectures: l.architectures, dependencies: l.dependencies ?? [],
        });
      }
      byName = parsed;
      break;
    } catch (e) {
      if (reportedProgress) ctx.log?.done?.();
      if (ctx.signal?.aborted) throw abortError(ctx.signal, 'download Arduino library index');
      const reason = formatFetchError(e, 'library index', ctx.signal);
      failed.push({ url: LIB_INDEX, attempt, error: reason });
      if (e?.httpStatus != null && !isRetryableHttpStatus(e.httpStatus)) break;
      if (attempt < LIB_INDEX_ATTEMPTS) {
        ctx.log?.info?.(`  retry ${attempt}: ${reason}`);
        try { await sleepAbortable(baseDelay * attempt, ctx.signal); }
        catch { throw abortError(ctx.signal, 'download Arduino library index'); }
      }
    } finally {
      ctrl.dispose();
    }
  }
  if (!byName) {
    const last = failed.at(-1)?.error ?? 'unknown error';
    throw fail('INDEX_UNAVAILABLE', `cannot download Arduino library index: ${last}`, {
      exit: EXIT.ENV,
      fix: 'check the network or proxy (HTTPS_PROXY / ITERB_MIRRORS), then retry',
      details: { url: LIB_INDEX, failed },
    });
  }
  await writeJsonAtomic(indexFile(ctx.env), { fetchedAt: new Date().toISOString(), byName });
  ctx._libraryIndex = byName;
  return Object.keys(byName).length;
}

/* 并发调 libraryIndex 时合并同一 ctx 的冷缓存加载/拉取，失败后清理 WeakMap 以便重试 */
const libraryIndexLoads = new WeakMap();

async function libraryIndex(ctx) {
  if (ctx._libraryIndex) return ctx._libraryIndex;
  let p = libraryIndexLoads.get(ctx);
  if (!p) {
    p = (async () => {
      const cached = await readJson(indexFile(ctx.env), null);
      if (cached?.byName && typeof cached.byName === 'object') {
        ctx._libraryIndex = cached.byName;
        return cached.byName;
      }
      await updateLibraryIndex(ctx);
      return ctx._libraryIndex;
    })().finally(() => { libraryIndexLoads.delete(ctx); });
    libraryIndexLoads.set(ctx, p);
  }
  return p;
}

const latest = (versions) => {
  let best = versions[0];
  for (let i = 1; i < versions.length; i++) {
    if (compareVersions(versions[i].version, best.version) > 0) best = versions[i];
  }
  return best;
};

const searchIndexCache = new WeakMap();
function searchIndexOf(index) {
  let rows = searchIndexCache.get(index);
  if (rows) return rows;
  rows = [];
  for (const [name, versions] of Object.entries(index)) {
    const l = latest(versions);
    const sentence = l.sentence ?? '';
    rows.push({
      name,
      nameLower: name.toLowerCase(),
      version: l.version,
      sentence: l.sentence,
      sentenceLower: sentence.toLowerCase(),
    });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  searchIndexCache.set(index, rows);
  return rows;
}

const nameMapCache = new WeakMap();
function lookupLibraryName(index, name) {
  let map = nameMapCache.get(index);
  if (!map) {
    map = new Map();
    for (const k of Object.keys(index)) {
      const folded = folderName(k).toLowerCase();
      if (!map.has(folded)) map.set(folded, k);
    }
    nameMapCache.set(index, map);
  }
  return map.get(folderName(String(name)).toLowerCase());
}

/* ------------------------------------------------------------------ *
 *  版本约束（library.properties depends= 与索引 dependencies 的写法）：
 *  "1.2.3" 精确；">=0.4.2"、"<2"、"^1.2"（同主版本）、"~1.2"（同次版本），空格或逗号组合
 * ------------------------------------------------------------------ */
function satisfies(version, constraint) {
  const parts = String(constraint).split(CONSTRAINT_SPLIT);
  for (let i = 0; i < parts.length; i++) {
    const c = parts[i];
    if (!c) continue;
    const m = CONSTRAINT_PART.exec(c);
    const op = m[1] ?? '=';
    const want = m[2];
    const d = compareVersions(version, want);
    if (op === '>=') { if (d < 0) return false; }
    else if (op === '<=') { if (d > 0) return false; }
    else if (op === '>') { if (d <= 0) return false; }
    else if (op === '<') { if (d >= 0) return false; }
    else if (op === '=') { if (d !== 0) return false; }
    else if (op === '^') {
      if (d < 0) return false;
      const wDot = want.indexOf('.');
      const vDot = version.indexOf('.');
      const wMaj = wDot < 0 ? want : want.slice(0, wDot);
      const vMaj = vDot < 0 ? version : version.slice(0, vDot);
      if (vMaj !== wMaj) return false;
    } else if (op === '~') {
      if (d < 0) return false;
      const wDot1 = want.indexOf('.');
      const wMaj = wDot1 < 0 ? want : want.slice(0, wDot1);
      const wDot2 = wDot1 < 0 ? -1 : want.indexOf('.', wDot1 + 1);
      const wMin = wDot1 < 0 ? '0' : (wDot2 < 0 ? want.slice(wDot1 + 1) : want.slice(wDot1 + 1, wDot2));
      const vDot1 = version.indexOf('.');
      const vMaj = vDot1 < 0 ? version : version.slice(0, vDot1);
      if (vMaj !== wMaj) return false;
      const vDot2 = vDot1 < 0 ? -1 : version.indexOf('.', vDot1 + 1);
      const vMin = vDot1 < 0 ? '' : (vDot2 < 0 ? version.slice(vDot1 + 1) : version.slice(vDot1 + 1, vDot2));
      if (vMin !== wMin) return false;
    }
  }
  return true;
}

function pickVersion(versions, constraint) {
  if (!constraint) return latest(versions);
  const target = libraryIndexVersion(constraint);
  for (let i = 0; i < versions.length; i++) {
    if (libraryIndexVersion(versions[i].version) === target) return versions[i];
  }
  let best = null;
  for (let i = 0; i < versions.length; i++) {
    const v = versions[i];
    if (satisfies(v.version, constraint) && (!best || compareVersions(v.version, best.version) > 0)) best = v;
  }
  return best;
}

export async function searchLibraries(ctx, q) {
  const needle = q.toLowerCase();
  const rows = searchIndexOf(await libraryIndex(ctx));
  const buckets = [[], [], [], []];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const inName = row.nameLower.includes(needle);
    if (inName || row.sentenceLower.includes(needle)) {
      const r = !inName ? 3 : row.nameLower === needle ? 0 : row.nameLower.startsWith(needle) ? 1 : 2;
      if (buckets[r].length < 50) buckets[r].push(row);
    }
  }
  const result = [];
  for (let r = 0; r < 4 && result.length < 50; r++) {
    const b = buckets[r];
    const need = Math.min(b.length, 50 - result.length);
    for (let i = 0; i < need; i++) {
      const { name, version, sentence } = b[i];
      result.push({ name, version, sentence });
    }
  }
  return result;
}

/* "Name@version" → {name, version}；版本取最后一个 @ 之后（库名本身不含 @），没有 @ 时 version 为 undefined */
function parseSpec(spec) {
  const at = String(spec).lastIndexOf('@');
  return at > 0 ? { name: spec.slice(0, at), version: spec.slice(at + 1) || undefined } : { name: String(spec), version: undefined };
}

/**
 * 锁 → [{name, version}]：接受 "Name@version" 字符串或 {name, version} 对象（iterb.lock.json 的形状）；每项必须写明版本。
 * @returns {Array<{name: string, version: string}>|null} 没给锁时为 null（不是空数组：空锁 = 存储里的库一个都不可见）
 */
export function parseLibraryPins(list) {
  if (list == null) return null;
  if (!Array.isArray(list)) throw fail('USAGE', 'lockedLibraries must be an array of "Name@version"', { exit: EXIT.USAGE });
  const pins = [];
  for (const item of list) {
    const { name, version } = typeof item === 'string' ? parseSpec(item) : { name: item?.name, version: item?.version };
    if (typeof name !== 'string' || !name.trim() || ['.', '..'].includes(name) || typeof version !== 'string'
      || !/^\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
      throw fail('USAGE', `locked library ${JSON.stringify(item)} must name an exact version (Name@version)`, { exit: EXIT.USAGE });
    }
    const previous = pins.find((p) => sameName(p.name, name));
    if (previous && libraryIndexVersion(previous.version) !== libraryIndexVersion(version)) {
      throw fail('USAGE', `conflicting locked versions for ${name}: ${previous.version}, ${version}`, { exit: EXIT.USAGE });
    }
    if (!previous) pins.push({ name, version });
  }
  return pins;
}

/* 每个调用独立等锁与取消；持有者取消后另一个项目可继续安装，不共享首个调用的 signal。 */
async function publishVersion(ctx, entry, dir) {
  throwIfAborted(ctx.signal, 'install library');
  if (await exists(dir)) return;
  await withLock(`${dir}.lock`, async () => {
    if (await exists(dir)) return;
    const archive = await download(entry, ctx);
    ctx.log?.step?.(`install ${path.relative(dirs(ctx.env).libraries, dir)}`);
    await extractArchive(archive, dir, { signal: ctx.signal });
  }, { signal: ctx.signal, log: ctx.log });
}

function archiveFileName(name, version, archive) {
  const explicit = archive.fileName ?? archive.archiveFileName;
  if (typeof explicit === 'string' && explicit.trim()) return path.basename(explicit.trim());
  try {
    const base = path.basename(new URL(archive.url).pathname);
    if (base && /\.(zip|tar\.gz|tgz|tar\.bz2|tar\.xz|tar\.zst|tar)$/i.test(base)) return decodeURIComponent(base);
  } catch { /* 无效 URL 交由 download 报错 */ }
  return `${folderName(name)}-${version}.zip`;
}

function directArchiveEntry(name, version, archive) {
  if (!archive || typeof archive !== 'object') return null;
  if (typeof version !== 'string' || !LIB_VER_RE.test(version.trim())) return null;
  const url = typeof archive.url === 'string' ? archive.url.trim() : '';
  const checksum = typeof archive.checksum === 'string' ? archive.checksum.trim() : '';
  if (!url || !checksum) return null;
  const norm = libraryIndexVersion(version);
  return {
    version: norm,
    url,
    checksum,
    size: archive.size,
    fileName: archiveFileName(name, norm, archive),
    dependencies: Array.isArray(archive.dependencies) ? archive.dependencies : [],
  };
}

/**
 * 安装库与其依赖。精确版本目录已发布即复用；依赖没写版本、或已装的某个版本满足约束时用已装的（离线可用、不顺手升级），否则装满足约束的最新版。
 * 提供了有效 archive（含 url 与 checksum）且 spec 指明精确版本时，直接走校验归档下载，跳过 5 MB 全量库索引。
 * @param {{dependencies?: boolean, archive?: {url: string, checksum: string, size?: number|string, fileName?: string, archiveFileName?: string, dependencies?: Array<{name: string, version?: string}>}}} [o]
 */
export async function installLibrary(ctx, spec, seen = new Set(), { dependencies = true, archive } = {}) {
  throwIfAborted(ctx.signal, 'install library');
  const { name, version } = parseSpec(spec);
  let realName = name;
  let entry = directArchiveEntry(name, version, archive);
  if (!entry) {
    const index = await libraryIndex(ctx);
    let versions = index[name];
    if (!versions) {
      realName = lookupLibraryName(index, name);
      versions = realName ? index[realName] : undefined;
    }
    if (!versions) throw fail('LIBRARY_UNKNOWN', `library "${name}" not in the Arduino library index`, { exit: EXIT.USAGE, fix: `iterb lib search ${name}` });
    entry = pickVersion(versions, version);
    if (!entry) throw fail('LIBRARY_VERSION_UNKNOWN', `${name}@${version} not found`, { exit: EXIT.USAGE, details: { versions: versions.map((v) => v.version) } });
  }
  const nameDir = path.join(dirs(ctx.env).libraries, folderName(realName));
  await migrateName(nameDir, ctx.signal);
  const dir = path.join(nameDir, versionFolder(entry.version));
  seen.add(realName);
  await publishVersion(ctx, entry, dir);
  if (dependencies && entry.dependencies.length) {
    let installed = null;
    for (const dep of entry.dependencies) {
      if (seen.has(dep.name)) continue;
      installed ??= await storeLibraries(ctx);
      const have = installed.some((l) => sameName(l.folder, dep.name) && (!dep.version || satisfies(libraryIndexVersion(l.version), dep.version)));
      if (have) { seen.add(dep.name); continue; }
      await installLibrary(ctx, dep.version ? `${dep.name}@${dep.version}` : dep.name, seen);
      installed = null;
    }
  }
  return { name: realName, version: entry.version, dir };
}

async function readInstalled(dir) {
  const f = path.join(dir, 'library.properties');
  const txt = await fs.readFile(f, 'utf8').catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  if (txt === null) return null;
  const p = parseProperties(txt);
  return { name: p.get('name'), version: p.get('version'), sentence: p.get('sentence'), dir };
}

/* ------------------------------------------------------------------ *
 *  旧布局迁移：libraries/<Name>/ 本身就是库（library.properties 在名称目录下）→ 搬进 <Name>/<规范版本>/。
 *  名称目录锁内两步 rename（<Name> → <Name>.migrate-<pid> → <Name>/<版本>），只看本地 library.properties，不联网；
 *  进程在两步之间中断留下的 .migrate-<pid>，下一次进锁时接着搬完（同一版本已发布则丢弃这份重复的）。
 * ------------------------------------------------------------------ */
async function leftovers(nameDir) {
  const parent = path.dirname(nameDir); const base = path.basename(nameDir);
  return (await fs.readdir(parent).catch(() => [])).filter((n) => n.startsWith(`${base}.migrate-`)).sort().map((n) => path.join(parent, n));
}

async function migrateName(nameDir, signal, hasLeftovers) {
  const need = hasLeftovers ?? (await leftovers(nameDir)).length > 0;
  if (!need && !(await exists(path.join(nameDir, 'library.properties')))) return;
  await withLock(`${nameDir}.lock`, async () => {
    if (await exists(path.join(nameDir, 'library.properties'))) {
      const parked = `${nameDir}.migrate-${process.pid}`;
      await rmrf(parked);
      await renameRetry(nameDir, parked);
    }
    for (const parked of await leftovers(nameDir)) {
      const lib = await readInstalled(parked);
      if (!lib) { await rmrf(parked); continue; }
      const target = path.join(nameDir, versionFolder(lib.version));
      await fs.mkdir(nameDir, { recursive: true });
      if (await exists(target)) await rmrf(parked); // 同一版本已发布：不可变，不替换
      else await renameRetry(parked, target);
    }
  }, { signal });
}

/**
 * 库存储里全部已发布的版本（旧的平铺安装先迁移），按名称目录、再按版本排序。
 * @returns {Promise<Array<{name: string, version: string, sentence?: string, dir: string, folder: string}>>}
 *   name/version/sentence 取自该版本的 library.properties；folder 是名称目录名（构建里的库目录名）
 */
export async function storeLibraries(ctx) {
  const root = dirs(ctx.env).libraries;
  const names = (await fs.readdir(root).catch(() => [])).filter((n) => !n.startsWith('.') && !/\.(lock|reclaim)$/.test(n));
  const migrateFolders = new Set();
  for (const n of names) {
    const m = /^(.+)\.migrate-\d+$/.exec(n);
    if (m) migrateFolders.add(m[1]);
  }
  const folders = [...new Set(names.map((n) => n.replace(/\.(migrate|extract)-\d+$/, '')))].sort();
  const perFolder = await Promise.all(folders.map(async (folder) => {
    const nameDir = path.join(root, folder);
    const hasLeftover = migrateFolders.has(folder);
    let dirents = await fs.readdir(nameDir, { withFileTypes: true }).catch(() => []);
    const hasFlatProps = dirents.some((e) => e.name === 'library.properties');
    if (hasLeftover || hasFlatProps) {
      await migrateName(nameDir, ctx.signal, hasLeftover);
      dirents = await fs.readdir(nameDir, { withFileTypes: true }).catch(() => []);
    }
    const versions = dirents
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !AUX.test(e.name)).map((e) => e.name)
      .sort((a, b) => compareVersions(a, b) || (a < b ? -1 : a > b ? 1 : 0));
    const libs = await Promise.all(versions.map((v) => readInstalled(path.join(nameDir, v))));
    const items = [];
    for (const lib of libs) {
      if (lib) items.push({ ...lib, name: lib.name ?? folder, version: lib.version ?? '', folder });
    }
    return items;
  }));
  return perFolder.flat();
}

/**
 * 构建可见的存储库。
 * - 没给锁（pins 为 null）：每个库名一个版本——最高版本；
 * - 给了锁：只有锁定的 名称+版本（版本按索引规范形比较），没锁的库、锁定库的其他版本都不可见。
 * @returns {{libraries: object[], missing: Array<{name, version}>}} 按名称目录排序；missing：锁里有、存储里没有的
 */
export function storeView(entries, pins) {
  const byFolder = (a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0);
  if (!pins) {
    const best = new Map();
    for (const e of entries) {
      const prev = best.get(e.folder);
      if (!prev || compareVersions(path.basename(e.dir), path.basename(prev.dir)) > 0) best.set(e.folder, e);
    }
    return { libraries: [...best.values()].sort(byFolder), missing: [] };
  }
  const byKey = new Map();
  const addKey = (k, rec) => {
    const list = byKey.get(k);
    if (list) list.push(rec);
    else byKey.set(k, [rec]);
  };
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const rec = { entry: e, base: path.basename(e.dir), normVer: libraryIndexVersion(e.version) };
    const kName = folderName(String(e.name)).toLowerCase();
    const kFolder = folderName(String(e.folder)).toLowerCase();
    addKey(kName, rec);
    if (kFolder !== kName) addKey(kFolder, rec);
  }
  const libraries = []; const seen = new Set(); const missing = [];
  for (const pin of pins) {
    const cands = byKey.get(folderName(String(pin.name)).toLowerCase());
    const wantFolder = versionFolder(pin.version);
    const wantVer = libraryIndexVersion(pin.version);
    let hit = null;
    if (cands) {
      for (let i = 0; i < cands.length; i++) {
        const c = cands[i];
        if (c.base === wantFolder && c.normVer === wantVer) { hit = c.entry; break; }
      }
    }
    if (!hit) missing.push(pin);
    else if (!seen.has(hit)) { seen.add(hit); libraries.push(hit); }
  }
  return { libraries: libraries.sort(byFolder), missing };
}

const listLibraries = async (ctx) => (await storeLibraries(ctx)).map(({ name, version, sentence, dir }) => ({ name, version, sentence, dir }));

export { satisfies as satisfiesVersion };

export async function libraryCommand(ctx, [action, ...rest], opts) {
  if (action === 'search') return searchLibraries(ctx, rest.join(' '));
  if (action === 'install' && rest[0]) return installLibrary(ctx, rest.join(' '), new Set(), opts);
  if (action === 'list') return listLibraries(ctx);
  if (action === 'update') return { libraries: await updateLibraryIndex(ctx) };
  throw fail('USAGE', 'usage: iterb lib search <text> | install <name[@version]> | list | update', { exit: EXIT.USAGE });
}
