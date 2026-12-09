/**
 * [INPUT]: 依赖 core/abort、core/net（重试/错误诊断）、core/config 的 dirs/loadConfig，core/fsx 的原子写，core/mirror 的索引快照候选，全局 fetch。
 * [OUTPUT]: 对外提供 updateIndexes、loadCatalog、findInCatalog（查不到且有索引从未取到时补取一次，仍缺则报 INDEX_UNAVAILABLE 并列出失败源）、
 *           findPlatform、findTool、searchBoards、compareVersions。
 * [POS]: store 的索引层；拉取并合并 Arduino package_index.json（多源，每候选源对瞬时网络/超时/408/429/5xx 最多 3 次重试并将内部超时格式化为 timed out，ctx.signal 取消即整体 ABORTED），是“有哪些板卡/平台/工具”的唯一真相源。
 *        配了 ITERB_MIRRORS 时每个索引先取团队镜像里的同名快照，取不到再回上游（上游被墙或很慢时不卡在索引上）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { abortError, anySignal, throwIfAborted } from '../core/abort.mjs';
import { dirs } from '../core/config.mjs';
import { fail, EXIT } from '../core/errors.mjs';
import { readJson, sha256, writeJsonAtomic } from '../core/fsx.mjs';
import { indexCandidates } from '../core/mirror.mjs';
import { formatFetchError, isRetryableHttpStatus, positiveMs, retryBaseMs, sleepAbortable } from '../core/net.mjs';

const FETCH_TIMEOUT_MS = 60_000;
const INDEX_ATTEMPTS = 3;

/* ------------------------------------------------------------------ *
 *  版本比较：major.minor.patch[-pre]；预发布版低于正式版（零分配字符扫描）
 * ------------------------------------------------------------------ */
export function compareVersions(a, b) {
  if (a === b) return 0;
  const sa = String(a);
  const sb = String(b);
  if (sa === sb) return 0;
  const da = sa.indexOf('-');
  const db = sb.indexOf('-');
  const ca = da < 0 ? sa.length : da;
  const cb = db < 0 ? sb.length : db;
  let ia = 0;
  let ib = 0;
  while (ia < ca || ib < cb) {
    let na = 0;
    if (ia < ca) {
      let end = sa.indexOf('.', ia);
      if (end < 0 || end > ca) end = ca;
      let p = ia;
      while (p < end && sa.charCodeAt(p) <= 32) p++;
      let sign = 1;
      if (p < end && (sa.charCodeAt(p) === 45 || sa.charCodeAt(p) === 43)) {
        if (sa.charCodeAt(p) === 45) sign = -1;
        p++;
      }
      while (p < end) {
        const c = sa.charCodeAt(p) - 48;
        if (c < 0 || c > 9) break;
        na = na * 10 + c;
        p++;
      }
      na *= sign;
      ia = end + 1;
    }
    let nb = 0;
    if (ib < cb) {
      let end = sb.indexOf('.', ib);
      if (end < 0 || end > cb) end = cb;
      let p = ib;
      while (p < end && sb.charCodeAt(p) <= 32) p++;
      let sign = 1;
      if (p < end && (sb.charCodeAt(p) === 45 || sb.charCodeAt(p) === 43)) {
        if (sb.charCodeAt(p) === 45) sign = -1;
        p++;
      }
      while (p < end) {
        const c = sb.charCodeAt(p) - 48;
        if (c < 0 || c > 9) break;
        nb = nb * 10 + c;
        p++;
      }
      nb *= sign;
      ib = end + 1;
    }
    if (na !== nb) return na - nb;
  }
  const hasPreA = da >= 0 && da + 1 < sa.length;
  const hasPreB = db >= 0 && db + 1 < sb.length;
  if (!hasPreA && !hasPreB) return 0;
  if (!hasPreA) return 1;
  if (!hasPreB) return -1;
  const preA = sa.slice(da + 1);
  const preB = sb.slice(db + 1);
  return preA === preB ? 0 : preA < preB ? -1 : 1;
}

function indexFile(env, url) {
  return path.join(dirs(env).indexes, `${sha256(url).slice(0, 16)}.json`);
}

async function fetchIndex(url, env, fetchImpl, signal) {
  const file = indexFile(env, url);
  const timeoutMs = positiveMs(env?.ITERB_INDEX_TIMEOUT_MS, FETCH_TIMEOUT_MS);
  const baseDelay = retryBaseMs(env);
  const errors = [];
  for (const source of indexCandidates(url, path.basename(file), env)) {
    let lastMsg = null;
    for (let attempt = 1; attempt <= INDEX_ATTEMPTS; attempt++) {
      if (signal?.aborted) throw abortError(signal, 'index update');
      try {
        const res = await fetchImpl(source.url, { signal: anySignal([signal, AbortSignal.timeout(timeoutMs)]), redirect: 'follow' });
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status}`);
          err.httpStatus = res.status;
          throw err;
        }
        const json = await res.json();
        /* 快照与本机缓存同形 {url, fetchedAt, body}，url 必须就是这个索引 */
        const body = source.snapshot ? (json?.url === url ? json.body : null) : json;
        if (!Array.isArray(body?.packages)) {
          const err = new Error(source.snapshot ? `not a snapshot of ${url}` : 'not a package_index (no packages[])');
          err.noRetry = true;
          throw err;
        }
        await writeJsonAtomic(file, { url, fetchedAt: new Date().toISOString(), body });
        return body.packages.length;
      } catch (e) {
        if (signal?.aborted) throw abortError(signal, 'index update');
        lastMsg = formatFetchError(e, '', signal);
        const stop = e?.noRetry || (e?.httpStatus != null && !isRetryableHttpStatus(e.httpStatus));
        if (stop || attempt >= INDEX_ATTEMPTS) break;
        try { await sleepAbortable(baseDelay * attempt, signal); }
        catch { throw abortError(signal, 'index update'); }
      }
    }
    if (lastMsg) errors.push(source.snapshot ? `${new URL(source.url).host}: ${lastMsg}` : lastMsg);
  }
  throw new Error(errors.join('; '));
}

/** 并发刷新全部索引；单个源失败不拖垮整体，如实记录在 failed[]；调用方取消（ctx.signal）则整体抛 ABORTED。 */
export async function updateIndexes({ cfg, env = process.env, fetch: fetchImpl = globalThis.fetch, signal }) {
  const results = await Promise.all(cfg.indexes.map(async (url) => {
    try { return { url, ok: true, packages: await fetchIndex(url, env, fetchImpl, signal) }; }
    catch (e) { return { url, ok: false, error: String(e.message ?? e) }; }
  }));
  throwIfAborted(signal, 'index update');
  return { updated: results.filter((r) => r.ok), failed: results.filter((r) => !r.ok) };
}

/* ------------------------------------------------------------------ *
 *  合并多份索引：同一 packager 可能分散在多个文件，按 name@version 去重
 * ------------------------------------------------------------------ */
const list = (x) => (Array.isArray(x) ? x : []);

/* 第三方索引质量参差：字段类型不对的条目直接忽略，不拖垮整个目录 */
function mergePackage(into, pkg, url) {
  if (!pkg?.name) return;
  let cur = into.get(pkg.name);
  if (!cur) {
    cur = { name: pkg.name, maintainer: pkg.maintainer, platforms: [], tools: [] };
    into.set(pkg.name, cur);
  }
  const platforms = list(pkg.platforms);
  if (platforms.length) {
    const seenP = cur.platforms.length ? new Set(cur.platforms.map((p) => `${p.architecture}@${p.version}`)) : null;
    for (let i = 0; i < platforms.length; i++) {
      const p = platforms[i];
      if (!p?.architecture || !p.version) continue;
      if (!seenP || !seenP.has(`${p.architecture}@${p.version}`)) cur.platforms.push({ ...p, packager: pkg.name, indexUrl: url });
    }
  }
  const tools = list(pkg.tools);
  if (tools.length) {
    const seenT = cur.tools.length ? new Set(cur.tools.map((t) => `${t.name}@${t.version}`)) : null;
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      if (!t?.name) continue;
      if (!seenT || !seenT.has(`${t.name}@${t.version}`)) cur.tools.push({ ...t, packager: pkg.name });
    }
  }
}

/* 读本地缓存的全部索引（并发读盘、按 cfg.indexes 原顺序合并）：没有缓存文件（从未取到）的记进 missing */
async function readCatalog(ctx) {
  const { cfg, env = process.env } = ctx;
  const loaded = await Promise.all(cfg.indexes.map((url) => readJson(indexFile(env, url), null)));
  const packages = new Map();
  const missing = [];
  for (let i = 0; i < cfg.indexes.length; i++) {
    const url = cfg.indexes[i];
    const cached = loaded[i];
    if (!cached) { missing.push(url); continue; }
    for (const pkg of list(cached.body.packages)) mergePackage(packages, pkg, url);
  }
  return { packages, missing };
}

/* 只补取 missing 里的索引（已缓存的不动），重载；failed 记下这一次仍没取到的源与原因 */
async function refillCatalog(ctx, catalog) {
  const r = await updateIndexes({ ...ctx, cfg: { ...ctx.cfg, indexes: catalog.missing } });
  return { ...(await readCatalog(ctx)), failed: r.failed };
}

/**
 * 全部索引都没有缓存时（首次使用）先拉取；部分缺失不在这里补，由 findInCatalog 在查不到时补取一次，
 * 免得离线时每次加载都去连网。返回 {packages, missing, failed?}：failed 只在本次拉取过时出现。
 */
export async function loadCatalog(ctx, { autoUpdate = true } = {}) {
  const catalog = await readCatalog(ctx);
  if (!autoUpdate || catalog.missing.length !== ctx.cfg.indexes.length) return catalog;
  const next = await refillCatalog(ctx, catalog);
  if (next.missing.length === ctx.cfg.indexes.length) {
    throw fail('INDEX_UNAVAILABLE', 'cannot download any board index', {
      exit: EXIT.ENV, fix: 'check the network (proxy: HTTPS_PROXY), then run: iterb update', details: { updated: [], failed: next.failed },
    });
  }
  return next;
}

/**
 * 在目录（缓存于 ctx.catalog）里按 find 查找。查不到且有从未取到的索引时，只补取这些索引一次（同一目录不重复补取）再查：
 * 首次拉取部分失败后，缺的那几份索引不会永远缺下去。
 * 仍查不到而仍有索引没取到 → INDEX_UNAVAILABLE（details.failed 逐源列出 URL 与原因），因为答案可能就在没取到的索引里；
 * optional 时改为返回 null（调用方对“没有”另有合法去处）。索引齐全仍查不到 → null，由调用方报 *_UNKNOWN。
 */
/* 并发调 findInCatalog 时合并同一 ctx 的首次加载与补取，避免多工具并发安装重复拉取索引 */
const catalogLoads = new WeakMap();
const catalogRefills = new WeakMap();

export async function findInCatalog(ctx, find, { subject, optional = false } = {}) {
  if (!ctx.catalog) {
    let p = catalogLoads.get(ctx);
    if (!p) {
      p = loadCatalog(ctx).then((c) => { ctx.catalog = c; return c; }).finally(() => { catalogLoads.delete(ctx); });
      catalogLoads.set(ctx, p);
    }
    await p;
  }
  let hit = find(ctx.catalog);
  if (hit) return hit;
  if (ctx.catalog.missing.length && !ctx.catalog.failed) {
    let p = catalogRefills.get(ctx);
    if (!p) {
      p = refillCatalog(ctx, ctx.catalog).then((c) => { ctx.catalog = c; return c; }).finally(() => { catalogRefills.delete(ctx); });
      catalogRefills.set(ctx, p);
    }
    await p;
    hit = find(ctx.catalog);
    if (hit) return hit;
  }
  if (!ctx.catalog.missing.length || optional) return null;
  const failed = ctx.catalog.failed ?? [];
  throw fail('INDEX_UNAVAILABLE', `${subject} is not in the available board indexes, and ${failed.length} could not be downloaded: ${failed.map((f) => `${f.url} (${f.error})`).join('; ')}`, {
    exit: EXIT.ENV, fix: 'check the network (proxy: HTTPS_PROXY), then run: iterb update', details: { subject, failed },
  });
}

export function findPlatform(catalog, vendor, arch, version) {
  const platforms = catalog.packages.get(vendor)?.platforms;
  if (!platforms?.length) return null;
  let best = null;
  for (let i = 0; i < platforms.length; i++) {
    const p = platforms[i];
    if (p.architecture !== arch) continue;
    if (version) {
      if (p.version === version) return p;
    } else if (!best || compareVersions(p.version, best.version) > 0) {
      best = p;
    }
  }
  return best;
}

export function findTool(catalog, packager, name, version) {
  return (catalog.packages.get(packager)?.tools ?? []).find((t) => t.name === name && t.version === version) ?? null;
}

/** 在索引里按板卡名/平台名模糊查询，只给每个平台的最新版本。 */
export function searchBoards(catalog, query = '') {
  const q = query.toLowerCase();
  const out = [];
  for (const pkg of catalog.packages.values()) {
    const latest = new Map();
    const platforms = pkg.platforms;
    for (let i = 0; i < platforms.length; i++) {
      const p = platforms[i];
      const cur = latest.get(p.architecture);
      if (!cur || compareVersions(p.version, cur.version) > 0) latest.set(p.architecture, p);
    }
    for (const p of latest.values()) {
      const platformId = `${pkg.name}:${p.architecture}`;
      const platformHit = `${platformId} ${p.name}`.toLowerCase().includes(q);
      const rawBoards = list(p.boards);
      const boards = [];
      for (let i = 0; i < rawBoards.length; i++) {
        const name = rawBoards[i]?.name;
        if (name && (platformHit || name.toLowerCase().includes(q))) boards.push(name);
      }
      if (boards.length || (platformHit && q)) {
        out.push({ platform: platformId, version: p.version, name: p.name, boards });
      }
    }
  }
  return out.sort((a, b) => a.platform.localeCompare(b.platform));
}

export async function clearIndexes(env = process.env) {
  await fs.rm(dirs(env).indexes, { recursive: true, force: true });
}
