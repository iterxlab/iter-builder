/**
 * [INPUT]: 依赖全局 fetch、node:fs、node:crypto，core/fsx 的锁与原子 rename，core/abort、core/net（重试判定/退避/错误诊断）。
 * [OUTPUT]: 对外提供 download({url, checksum, size, fileName}, {env, log, fetch, signal}) → 本地归档路径、parseChecksum、
 *           exportMirror（导出内容寻址镜像树 sha256/<hex>/<文件名> 与索引快照 indexes/，附 manifest.json）。
 * [POS]: store 的字节层；按校验和内容寻址落盘，依次尝试镜像候选（core/mirror）再回退官方源，Range 断点续传，
 *        整文件下载在流式落盘的同时计算校验和（省掉二次全量读盘；断点续传与 416 仍走 hashFile 复验），校验通过才提升为正式文件，已存在直接复用（离线安全）。
 *        单源重试覆盖网络错误、内部超时及 HTTP 408/429/5xx（带可取消短退避，内部超时格式化为 timed out）；调用方取消（ctx.signal）与 30 分钟超时合并成请求的 signal，取消即删 .part、释放锁、抛 ABORTED。
 *        .part 只按校验和归属（同一份字节，换源接着续）：网络失败保留，下次调用（含进程重启后）从断点继续；只有校验不符才作废。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirs } from '../core/config.mjs';
import { fail, EXIT } from '../core/errors.mjs';
import { abortError, anySignal } from '../core/abort.mjs';
import { exists, renameRetry, withLock } from '../core/fsx.mjs';
import { candidates } from '../core/mirror.mjs';
import { formatFetchError, isRetryableHttpStatus, retryBaseMs, sleepAbortable } from '../core/net.mjs';

const ALGOS = { 'SHA-256': 'sha256', 'SHA-1': 'sha1', MD5: 'md5' };

/** "SHA-256:abcd…" → {algo:'sha256', hex}；未知格式直接失败，不做“无校验下载”。 */
export function parseChecksum(checksum) {
  const m = /^([A-Za-z0-9-]+):([0-9a-fA-F]+)$/.exec(String(checksum ?? ''));
  const algo = m && ALGOS[m[1].toUpperCase()];
  if (!algo) throw fail('CHECKSUM_UNSUPPORTED', `unsupported checksum "${checksum}"`, { exit: EXIT.VERIFY });
  return { algo, hex: m[2].toLowerCase() };
}

function hashFile(p, algo) {
  return new Promise((resolve, reject) => {
    const h = createHash(algo);
    createReadStream(p).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

async function fetchRange(fetchImpl, url, offset, signal) {
  const headers = offset ? { Range: `bytes=${offset}-` } : {};
  const res = await fetchImpl(url, { headers, redirect: 'follow', signal });
  if (res.status === 416) return { done: true };
  if (!res.ok) {
    const err = fail('DOWNLOAD_FAILED', `GET ${url} → HTTP ${res.status}`, { exit: EXIT.ENV, fix: 'check the network, then retry (download resumes)' });
    err.httpStatus = res.status;
    throw err;
  }
  return { res, append: offset > 0 && res.status === 206 };
}

async function fetchTo(fetchImpl, item, url, part, algo, log, cancel) {
  const signal = anySignal([cancel, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  const have = await fs.stat(part).then((s) => s.size, () => 0);
  const { res, append, done } = await fetchRange(fetchImpl, url, have, signal);
  if (done) return null;
  const total = Number(res.headers.get('content-length') || 0) + (append ? have : 0);
  let got = append ? have : 0;
  /* 整文件下载（!append）：落盘同时流式计算哈希，省掉下载后的二次全量读盘；断点续传（append）走 hashFile 全量复验 */
  const hash = !append ? createHash(algo) : null;
  const body = res.body ? Readable.fromWeb(res.body) : Readable.from([]);
  const tap = new Transform({
    transform(chunk, _enc, cb) {
      got += chunk.length;
      hash?.update(chunk);
      log.progress(item.fileName, got, total || item.size);
      cb(null, chunk);
    },
  });
  await pipeline(body, tap, createWriteStream(part, { flags: append ? 'a' : 'w' }), { signal });
  log.done();
  return hash ? hash.digest('hex') : null;
}

/**
 * @param {{url: string, checksum: string, size?: number|string, fileName: string}} item
 * @param {{env?, log, fetch?, signal?: AbortSignal}} ctx  signal：调用方取消——立即中止请求、删掉 .part、释放锁并抛 ABORTED（不换源、不重试）
 * @returns {Promise<string>} 已验证归档的绝对路径
 */
export async function download(item, { env = process.env, log, fetch: fetchImpl = globalThis.fetch, signal }) {
  const { algo, hex } = parseChecksum(item.checksum);
  const dest = path.join(dirs(env).downloads, `${algo}-${hex}`, item.fileName);
  if (await exists(dest)) return dest;
  await fs.mkdir(path.dirname(dest), { recursive: true });
  return withLock(`${dest}.lock`, async () => {
    if (await exists(dest)) return dest;
    const part = `${dest}.part`;
    const errors = [];
    /* 逐个候选源：镜像失败或字节不符都换下一个，官方源兜底。
     * .part 属于“这个校验和的文件”而不是某个源：各源给的是同一份字节，网络中断后换源（或下次调用）用 Range 接着续；
     * 拼出来的字节最终仍要过校验，不符才说明某个源给的内容不对——那时整份作废，下一个源从零开始 */
    for (const url of candidates(item.url, { env, algo, hex, fileName: item.fileName })) {
      log.step(`download ${item.fileName}${url === item.url ? '' : ` (mirror ${new URL(url).host})`}`);
      try {
        const streamed = await fetchWithRetry(fetchImpl, item, url, part, algo, log, signal, env);
        const actual = streamed ?? await hashFile(part, algo);
        if (actual === hex) { await renameRetry(part, dest); return dest; }
        await fs.rm(part, { force: true });
        errors.push(`${new URL(url).host}: ${algo} mismatch (${actual.slice(0, 12)}…)`);
      } catch (e) {
        /* 取消不是网络故障：不换下一个源，半截文件作废 */
        if (signal?.aborted) { await fs.rm(part, { force: true }); throw abortError(signal, `download ${item.fileName}`); }
        errors.push(`${new URL(url).host}: ${formatFetchError(e, '', signal)}`);
      }
    }
    /* 全部源都失败：网络故障留下的 .part 保留，联网后再调用从断点续传 */
    const mismatch = errors.every((e) => e.includes('mismatch'));
    throw fail(mismatch ? 'CHECKSUM_MISMATCH' : 'DOWNLOAD_FAILED', `${item.fileName}: ${errors.join('; ')}`, {
      exit: mismatch ? EXIT.VERIFY : EXIT.ENV, fix: mismatch ? 'the upstream index and file disagree; try again later or report upstream' : 'check the network (proxy: HTTPS_PROXY; mirror: ITERB_MIRROR=cn|off), then retry — downloads resume',
    });
  }, { signal, log });
}

async function fetchWithRetry(fetchImpl, item, url, part, algo, log, signal, env) {
  const baseDelay = retryBaseMs(env);
  for (let attempt = 1; ; attempt++) {
    try { return await fetchTo(fetchImpl, item, url, part, algo, log, signal); }
    catch (e) {
      if (signal?.aborted) throw e;
      const status = e?.httpStatus ?? (/HTTP (\d{3})\b/.exec(e?.message ?? '')?.[1] ? Number(/HTTP (\d{3})\b/.exec(e.message)[1]) : null);
      if (attempt >= 3 || (status !== null && !isRetryableHttpStatus(status))) throw e;
      const reason = formatFetchError(e, '', signal);
      log?.info?.(`  retry ${attempt}: ${reason}`);
      await sleepAbortable(baseDelay * attempt, signal);
    }
  }
}

/* ------------------------------------------------------------------ *
 *  导出内容寻址镜像树：<dir>/sha256/<hex>/<文件名>，可直接上传到任意静态存储，
 *  再以 ITERB_MIRRORS=<base> 供团队使用（需安装时设 ITERB_KEEP_DOWNLOADS=1 保留归档）。
 *  同时导出索引快照 <dir>/indexes/（板卡索引与库索引的本机缓存，上游被墙时由镜像供给），
 *  以及 manifest.json（每个文件的路径、sha256 与字节数，供上传后逐个核对）
 * ------------------------------------------------------------------ */
export async function exportMirror(env, outDir) {
  const root = dirs(env).downloads; const files = [];
  const copy = async (from, rel) => {
    const to = path.join(outDir, rel);
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.copyFile(from, to);
    files.push({ path: rel.split(path.sep).join('/'), sha256: await hashFile(to, 'sha256'), size: (await fs.stat(to)).size });
  };
  for (const d of await fs.readdir(root).catch(() => [])) {
    const m = /^sha256-([0-9a-f]{64})$/.exec(d);
    if (!m) continue;
    for (const f of await fs.readdir(path.join(root, d))) {
      if (f.endsWith('.part') || f.endsWith('.lock')) continue;
      await copy(path.join(root, d, f), path.join('sha256', m[1], f));
    }
  }
  const indexes = dirs(env).indexes;
  for (const f of await fs.readdir(indexes).catch(() => [])) {
    if (f.endsWith('.json')) await copy(path.join(indexes, f), path.join('indexes', f));
  }
  const manifest = { schema: 'iterb.mirror/1', createdAt: new Date().toISOString(), files };
  await fs.writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir: outDir, files: files.map((f) => f.path) };
}
