/**
 * [INPUT]: 依赖 node:zlib、node:fs、core/proc 的 run、core/fsx 的 stagingPath、core/abort 与 ./real-paths。Windows 系统 tar 未内置 bzip2 时，由 ./bzip2 把字节流交给同一套 untar。
 * [OUTPUT]: 对外提供 extractArchive(archive, destDir, {signal?})：解到 destDir，单一根目录自动剥离；signal 取消时逐条目停下、清掉暂存并抛 ABORTED。
 * [POS]: store 的解包层；零依赖 tar/zip 读取器，逐条目校验路径不逃逸，链接按磁盘上的真实位置校验（系统 tar 解出来的也查），保留可执行位与符号链接。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fail, EXIT } from '../core/errors.mjs';
import { throwIfAborted } from '../core/abort.mjs';
import { exists, renameRetry, rmrf, stagingPath } from '../core/fsx.mjs';
import { run } from '../core/proc.mjs';
import { toolDetails, toolReason, withFirstError } from '../core/tool-output.mjs';
import { assertLinksInside, resolveInside, unsafeLink } from './real-paths.mjs';

const WIN = process.platform === 'win32';
const SYSTEM_TAR = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const inflateRawAsync = promisify(zlib.inflateRaw);
const SMALL_TAR_BYTES = 256 * 1024;
const SMALL_ZIP_BYTES = 1024 * 1024;
const EXTRACT_CONCURRENCY = 16;

/* ------------------------------------------------------------------ *
 *  路径安全：条目必须落在 root 内；绝对路径、..、盘符一律拒绝
 * ------------------------------------------------------------------ */
function safeJoin(root, name) {
  const clean = name.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!clean || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) return null;
  const full = path.resolve(root, clean);
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

/* 有界字节读取器：把 async iterable 变成 readExact/pipe/skip 原语 */
class Reader {
  constructor(iterable) { this.it = iterable[Symbol.asyncIterator](); this.buf = Buffer.alloc(0); this.eof = false; }
  async fill(n) {
    if (this.buf.length >= n || this.eof) return;
    const chunks = this.buf.length ? [this.buf] : [];
    let total = this.buf.length;
    while (total < n && !this.eof) {
      const { value, done } = await this.it.next();
      if (done) this.eof = true;
      else if (value.length) { chunks.push(value); total += value.length; }
    }
    this.buf = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  }
  async read(n) { await this.fill(n); const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return out; }
  async drain(n, sink) {
    for (let left = n; left > 0;) {
      await this.fill(1);
      if (!this.buf.length) throw new Error('truncated archive');
      const take = this.buf.subarray(0, Math.min(left, this.buf.length));
      this.buf = this.buf.subarray(take.length); left -= take.length;
      if (sink) await sink(take);
    }
  }
}

const str = (b, s, n) => b.subarray(s, s + n).toString('utf8').replace(/\0.*$/s, '');
const oct = (b, s, n) => parseInt(str(b, s, n).trim() || '0', 8);

const invalidTar = (reason) => fail('ARCHIVE_INVALID', `invalid tar archive: ${reason}`, { exit: EXIT.VERIFY });

/* PAX 的记录长度包含长度字段和换行，按字节计数。只保留当前条目需要的路径字段。 */
function parsePax(bytes) {
  const out = {};
  for (let i = 0; i < bytes.length;) {
    const sp = bytes.indexOf(32, i);
    if (sp <= i) throw invalidTar('PAX length');
    const digits = bytes.toString('latin1', i, sp);
    if (!/^[0-9]+$/.test(digits)) throw invalidTar('PAX length');
    const len = Number(digits);
    const end = i + len;
    if (!Number.isSafeInteger(len) || end <= sp + 3 || end > bytes.length || bytes[end - 1] !== 10) {
      throw invalidTar('PAX record');
    }
    const rec = bytes.toString('utf8', sp + 1, end - 1);
    const eq = rec.indexOf('=');
    if (eq < 1) throw invalidTar('PAX key');
    const key = rec.slice(0, eq);
    if (key === 'path' || key === 'linkpath') out[key] = rec.slice(eq + 1);
    i = end;
  }
  return out;
}

async function ensureDir(dir, madeDirs) {
  const existing = madeDirs.get(dir);
  if (existing === true) return;
  if (existing) { await existing; return; }
  const p = fs.mkdir(dir, { recursive: true }).then(() => { madeDirs.set(dir, true); });
  madeDirs.set(dir, p);
  await p;
}

async function untar(iterable, root, links, signal, verifyHeaders = false) {
  const reader = new Reader(iterable);
  const madeDirs = new Map([[root, true]]);
  const pendingWrites = new Set();
  const byPath = new Map();
  let writeError = null;
  let hasEntry = false;
  let pax = {}; let longName = null; let longLink = null;

  const scheduleWrite = async (full, data, perm) => {
    const prev = byPath.get(full);
    const task = (async () => {
      if (prev) await prev;
      await ensureDir(path.dirname(full), madeDirs);
      await fs.writeFile(full, data, { mode: perm });
    })();
    byPath.set(full, task);
    const tracked = task.then(
      () => { if (byPath.get(full) === task) byPath.delete(full); pendingWrites.delete(tracked); },
      (err) => { if (!writeError) writeError = err; if (byPath.get(full) === task) byPath.delete(full); pendingWrites.delete(tracked); },
    );
    pendingWrites.add(tracked);
    if (pendingWrites.size >= EXTRACT_CONCURRENCY) await Promise.race(pendingWrites);
  };

  const flushWrites = async () => {
    if (pendingWrites.size) await Promise.all(pendingWrites);
    if (writeError) throw writeError;
  };

  try {
    for (;;) {
      if (writeError) throw writeError;
      throwIfAborted(signal, 'extract');
      const h = await reader.read(512);
      if (verifyHeaders && h.length < 512) throw invalidTar('truncated header');
      if (h.length < 512 || h.every((x) => x === 0)) {
        if (verifyHeaders && !hasEntry) throw invalidTar('empty package');
        await flushWrites(); return;
      }
      const type = String.fromCharCode(h[156] || 48);
      const size = oct(h, 124, 12); const pad = (512 - (size % 512)) % 512;
      if (verifyHeaders) {
        // tar 校验和字段本身按八个空格求和。
        let sum = 0;
        for (let i = 0; i < h.length; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
        if (sum !== oct(h, 148, 8) || !Number.isSafeInteger(size) || size < 0) throw invalidTar('entry header');
      }
      if ('xgLK'.includes(type)) {
        if (type === 'g') { await reader.drain(size + pad); continue; }
        if (verifyHeaders && size > SMALL_TAR_BYTES) throw invalidTar('metadata exceeds buffer');
        const body = await reader.read(size);
        if (body.length !== size) throw invalidTar('truncated metadata');
        await reader.drain(pad);
        if (type === 'x') pax = parsePax(body);
        if (type === 'L') longName = str(body, 0, size);
        if (type === 'K') longLink = str(body, 0, size);
        continue;
      }
      const prefix = str(h, 345, 155);
      const name = pax.path ?? longName ?? (prefix ? `${prefix}/${str(h, 0, 100)}` : str(h, 0, 100));
      const linkName = pax.linkpath ?? longLink ?? str(h, 157, 100);
      pax = {}; longName = null; longLink = null;
      if (/^(\.\/?)?$/.test(name)) { await reader.drain(size + pad); continue; } /* "./" 根目录条目 */
      const full = safeJoin(root, name);
      if (!full) throw fail('ARCHIVE_UNSAFE', `archive entry escapes target: ${name}`, { exit: EXIT.VERIFY });
      hasEntry = true;
      if (type === '0' || type === '7') {
        const perm = oct(h, 100, 8) & 0o111 ? 0o755 : 0o644;
        if (size <= SMALL_TAR_BYTES) {
          const data = size ? await reader.read(size) : Buffer.alloc(0);
          if (data.length < size) throw new Error('truncated archive');
          await scheduleWrite(full, data, perm);
        } else {
          const prev = byPath.get(full);
          if (prev) await prev;
          await ensureDir(path.dirname(full), madeDirs);
          const fh = await fs.open(full, 'w', perm);
          try { await reader.drain(size, (c) => fh.write(c)); } finally { await fh.close(); }
        }
      } else {
        await reader.drain(size);
        if (type === '5') await ensureDir(full, madeDirs);
        if (type === '2') links.push({ kind: 'sym', full, target: linkName });
        if (type === '1') links.push({ kind: 'hard', full, target: safeJoin(root, linkName) });
      }
      await reader.drain(pad);
    }
  } catch (err) {
    await Promise.allSettled(pendingWrites);
    throw err;
  }
}

/* ------------------------------------------------------------------ *
 *  zip：单次读中央目录（含 zip64），小文件并发直读解压，大文件流式 inflate
 * ------------------------------------------------------------------ */
async function readAt(fh, pos, len) {
  const b = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(b, got, len - got, pos + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got === len ? b : b.subarray(0, got);
}

const EOCD_SIG = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

async function zipDirectory(fh, fileSize) {
  const tailLen = Math.min(fileSize, 65_557);
  const tail = await readAt(fh, fileSize - tailLen, tailLen);
  const e = tail.lastIndexOf(EOCD_SIG);
  if (e < 0) throw fail('ARCHIVE_INVALID', 'zip end-of-central-directory not found', { exit: EXIT.VERIFY });
  let count = tail.readUInt16LE(e + 10);
  let cdSize = tail.readUInt32LE(e + 12);
  let offset = tail.readUInt32LE(e + 16);
  if (offset === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) {
    const loc = tail.readBigUInt64LE(e - 20 + 8);
    const rec = await readAt(fh, Number(loc), 56);
    count = Number(rec.readBigUInt64LE(32));
    cdSize = Number(rec.readBigUInt64LE(40));
    offset = Number(rec.readBigUInt64LE(48));
  }
  return { count, offset, cdSize };
}

function zip64Extra(extra, entry) {
  for (let i = 0; i + 4 <= extra.length;) {
    const id = extra.readUInt16LE(i); const len = extra.readUInt16LE(i + 2); let p = i + 4;
    if (id === 1) {
      if (entry.size === 0xffffffff) { entry.size = Number(extra.readBigUInt64LE(p)); p += 8; }
      if (entry.csize === 0xffffffff) { entry.csize = Number(extra.readBigUInt64LE(p)); p += 8; }
      if (entry.local === 0xffffffff) entry.local = Number(extra.readBigUInt64LE(p));
    }
    i += 4 + len;
  }
}

async function zipEntries(fh, fileSize) {
  const { count, offset, cdSize } = await zipDirectory(fh, fileSize);
  const cd = await readAt(fh, offset, cdSize);
  const entries = new Array(count);
  let pos = 0;
  for (let i = 0; i < count; i++) {
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const entry = {
      name: cd.toString('utf8', nameStart, extraStart),
      method: cd.readUInt16LE(pos + 10),
      csize: cd.readUInt32LE(pos + 20),
      size: cd.readUInt32LE(pos + 24),
      local: cd.readUInt32LE(pos + 42),
      mode: (cd.readUInt16LE(pos + 4) >> 8) === 3 ? cd.readUInt32LE(pos + 38) >>> 16 : 0,
    };
    if (extraLen) zip64Extra(cd.subarray(extraStart, extraStart + extraLen), entry);
    entries[i] = entry;
    pos = extraStart + extraLen + commentLen;
  }
  return entries;
}

async function writeEntry(reader, full, size, mode) {
  const perm = mode & 0o111 ? 0o755 : 0o644;
  const fh = await fs.open(full, 'w', perm);
  try {
    await reader.drain(size, (c) => fh.write(c));
  } finally {
    await fh.close();
  }
}

async function unzipEntry(archive, fh, entry, full, links) {
  const lh = await readAt(fh, entry.local, 30);
  const start = entry.local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  const isSymlink = (entry.mode & 0o170000) === 0o120000;
  if (entry.csize <= SMALL_ZIP_BYTES) {
    const compressed = entry.csize ? await readAt(fh, start, entry.csize) : Buffer.alloc(0);
    const data = entry.csize && entry.method === 8 ? await inflateRawAsync(compressed) : compressed;
    if (isSymlink) {
      links.push({ kind: 'sym', full, target: data.toString('utf8') });
      return;
    }
    await fs.writeFile(full, data, { mode: entry.mode & 0o111 ? 0o755 : 0o644 });
    return;
  }
  const raw = createReadStream(archive, { start, end: start + entry.csize - 1 });
  const body = entry.method === 8 ? raw.pipe(zlib.createInflateRaw()) : raw;
  if (entry.method === 8) raw.on('error', (err) => body.destroy(err));
  if (isSymlink) {
    const chunks = []; for await (const c of body) chunks.push(c);
    links.push({ kind: 'sym', full, target: Buffer.concat(chunks).toString('utf8') });
    return;
  }
  await writeEntry(new Reader(body), full, entry.size, entry.mode);
}

async function unzip(archive, root, links, signal) {
  const fh = await fs.open(archive, 'r');
  try {
    const entries = await zipEntries(fh, (await fh.stat()).size);
    const dirsToMake = new Set();
    const files = [];
    for (let i = 0; i < entries.length; i++) {
      throwIfAborted(signal, 'extract');
      const entry = entries[i];
      const full = safeJoin(root, entry.name);
      if (!full) throw fail('ARCHIVE_UNSAFE', `archive entry escapes target: ${entry.name}`, { exit: EXIT.VERIFY });
      if (entry.name.endsWith('/')) dirsToMake.add(full);
      else {
        dirsToMake.add(path.dirname(full));
        files.push({ entry, full });
      }
    }
    await Promise.all([...dirsToMake].map((d) => fs.mkdir(d, { recursive: true })));
    let next = 0;
    let firstErr = null;
    const worker = async () => {
      while (!firstErr && next < files.length) {
        const idx = next++;
        try {
          throwIfAborted(signal, 'extract');
          await unzipEntry(archive, fh, files[idx].entry, files[idx].full, links);
        } catch (e) {
          firstErr ??= e;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(EXTRACT_CONCURRENCY, files.length) }, worker));
    if (firstErr) throw firstErr;
  } finally { await fh.close(); }
}

/* ------------------------------------------------------------------ *
 *  链接最后落地：链接自身的位置与它指向的位置都按已经落地的链接解析，不准离开 root；Windows 无权限时退化为复制。
 *  复制的来源可能是还没落地的另一个链接，所以缺来源的先放一放，直到一轮下来没有进展。
 *  最后仍缺来源的符号链接是归档自带的悬空链接（POSIX 上也只会得到打不开的链接），不算解包失败；硬链接缺来源、复制失败都是安装不完整，直接报错
 * ------------------------------------------------------------------ */
async function materializeLinks(root, links) {
  let waiting = links;
  for (;;) {
    const missing = [];
    for (const l of waiting) if (!(await placeLink(root, l))) missing.push(l);
    if (missing.length === waiting.length) break;
    waiting = missing;
  }
  const hard = waiting.find((l) => l.kind === 'hard');
  if (hard) throw fail('EXTRACT_FAILED', `the archive hard-links ${hard.full} to ${hard.target}, which it does not contain`, { exit: EXIT.ENV, details: { path: hard.full, target: hard.target } });
}

/* 链接自身与来源的真实位置；建目录、删旧文件、建链接、复制都只用这两个路径 */
async function realPlace(root, l) {
  const parent = await resolveInside(root, root, path.relative(root, path.dirname(l.full)));
  const target = parent && l.target && (l.kind === 'hard'
    ? await resolveInside(root, root, path.relative(root, l.target))
    : await resolveInside(root, parent, l.target));
  if (!target) throw unsafeLink(l.full);
  return { full: path.join(parent, path.basename(l.full)), target };
}

/* 落地一个链接；来源还不存在返回 false */
async function placeLink(root, l) {
  const { full, target } = await realPlace(root, l);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.rm(full, { force: true, recursive: true });
  try {
    if (l.kind === 'hard') await fs.link(target, full);
    else await fs.symlink(l.target, full);
    return true;
  } catch (linkError) {
    if (!(await exists(target))) return false;
    /* 复制会跟着来源目录里的链接读文件：先确认它们此刻也都在包里 */
    if ((await fs.stat(target)).isDirectory()) await assertLinksInside(root, target);
    try { await fs.cp(target, full, { recursive: true, dereference: true }); } catch (e) {
      throw fail('EXTRACT_FAILED', `cannot place ${l.full}: linking to ${target} failed (${linkError.message}) and so did copying it (${e.message})`, {
        exit: EXIT.ENV, details: { path: l.full, target, link: linkError.code, copy: e.code }, fix: 'free disk space or fix the folder permissions, then retry',
      });
    }
    return true;
  }
}

async function systemTar(archive, root, signal) {
  const tar = SYSTEM_TAR;
  const r = await run(tar, ['-xf', archive, '-C', root], { timeoutMs: 30 * 60_000, signal });
  throwIfAborted(signal, 'extract');
  if (r.code !== 0) {
    const details = toolDetails(`${tar} -xf ${archive} -C ${root}`, r);
    throw fail('EXTRACT_FAILED', withFirstError(`system tar could not extract ${path.basename(archive)} (${toolReason(r, tar)})`, details), {
      exit: EXIT.ENV, details, fix: 'install xz/bzip2 support for tar (Linux: apt install xz-utils bzip2), then retry',
    });
  }
}

/* 老版 Windows tar 会从 PATH 调用 bzip2 -d。先查内建能力，避免依赖用户机器上的可执行文件。 */
async function windowsBzip2Tar(archive, root, links, signal) {
  const info = await run(SYSTEM_TAR, ['--version'], { timeoutMs: 5000, signal });
  throwIfAborted(signal, 'extract');
  if (info.code === 0 && /\bbz2lib\//i.test(info.stdout)) return systemTar(archive, root, signal);
  const { readBzip2 } = await import('./bzip2.mjs');
  const stream = readBzip2(archive, signal);
  try {
    await untar(stream, root, links, signal, true);
    // tar 的结束标记早于压缩流尾部，必须读完并验证 CRC 再提升暂存目录。
    for await (const _ of stream) throwIfAborted(signal, 'extract');
  } finally { await stream.return(); }
}

async function extractInto(archive, root, signal) {
  const name = archive.toLowerCase(); const links = [];
  if (name.endsWith('.zip')) await unzip(archive, root, links, signal);
  else if (/\.(tar\.gz|tgz)$/.test(name)) await untar(createReadStream(archive).pipe(zlib.createGunzip()), root, links, signal);
  /* .tar.zst 与裸 .zst（实为 zstd 压缩的 tar，如 Silicon Labs 核心）：Node 22.15+ 进程内解，否则交系统 tar */
  else if (/\.(tar\.)?zst$/.test(name) && zlib.createZstdDecompress) await untar(createReadStream(archive).pipe(zlib.createZstdDecompress()), root, links, signal);
  else if (name.endsWith('.tar')) await untar(createReadStream(archive), root, links, signal);
  else if (WIN && /\.(tar\.bz2|tbz2)$/.test(name)) await windowsBzip2Tar(archive, root, links, signal);
  else if (/\.(tar\.(bz2|xz|zst)|tbz2|txz|zst)$/.test(name)) await systemTar(archive, root, signal);
  else throw fail('ARCHIVE_UNSUPPORTED', `unsupported archive format: ${path.basename(archive)}`, { exit: EXIT.ENV });
  await materializeLinks(root, links);
}

/** 解包到 destDir（原子提升）；归档只有一个顶层目录时剥掉它，与 Arduino 约定一致。 */
export async function extractArchive(archive, destDir, { signal } = {}) {
  const staging = stagingPath(destDir);
  await rmrf(staging); await fs.mkdir(staging, { recursive: true });
  try {
    await extractInto(archive, await fs.realpath(staging), signal);
    throwIfAborted(signal, 'extract');
    const top = (await fs.readdir(staging, { withFileTypes: true })).filter((e) => !e.name.startsWith('._') && e.name !== '__MACOSX');
    const src = top.length === 1 && top[0].isDirectory() ? path.join(staging, top[0].name) : staging;
    /* 后落地的链接会改变先落地的指向，剥掉单一根目录会改变边界，系统 tar 不经上面的检查：所以提升前整体再查一遍 */
    await assertLinksInside(await fs.realpath(src));
    await rmrf(destDir); await fs.mkdir(path.dirname(destDir), { recursive: true });
    await renameRetry(src, destDir);
  } finally { await rmrf(staging); }
}
