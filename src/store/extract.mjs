/**
 * [INPUT]: 依赖 node:zlib（gzip/zstd/inflateRaw）、node:fs，core/proc 的 run（仅 bz2/xz 交给系统 tar），core/fsx 的 stagingPath，core/abort。
 * [OUTPUT]: 对外提供 extractArchive(archive, destDir, {signal?})：解到 destDir，单一根目录自动剥离；signal 取消时逐条目停下、清掉暂存并抛 ABORTED。
 * [POS]: store 的解包层；零依赖 tar/zip 读取器，逐条目校验路径不逃逸，保留可执行位与符号链接。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fail, EXIT } from '../core/errors.mjs';
import { throwIfAborted } from '../core/abort.mjs';
import { renameRetry, rmrf, stagingPath } from '../core/fsx.mjs';
import { run } from '../core/proc.mjs';

const WIN = process.platform === 'win32';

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
    while (this.buf.length < n && !this.eof) {
      const { value, done } = await this.it.next();
      if (done) this.eof = true; else this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    }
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

function parsePax(text) {
  const out = {};
  for (let i = 0; i < text.length;) {
    const sp = text.indexOf(' ', i); const len = parseInt(text.slice(i, sp), 10);
    const rec = text.slice(sp + 1, i + len - 1); const eq = rec.indexOf('=');
    out[rec.slice(0, eq)] = rec.slice(eq + 1); i += len;
  }
  return out;
}

async function writeEntry(reader, file, size, mode) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const fh = await fs.open(file, 'w', mode & 0o111 ? 0o755 : 0o644);
  try { await reader.drain(size, (c) => fh.write(c)); } finally { await fh.close(); }
}

async function untar(iterable, root, links, signal) {
  const reader = new Reader(iterable);
  let pax = {}; let longName = null; let longLink = null;
  for (;;) {
    throwIfAborted(signal, 'extract');
    const h = await reader.read(512);
    if (h.length < 512 || h.every((x) => x === 0)) return;
    const type = String.fromCharCode(h[156] || 48);
    const size = oct(h, 124, 12); const pad = (512 - (size % 512)) % 512;
    if ('xgLK'.includes(type)) {
      const body = (await reader.read(size)).toString('utf8'); await reader.drain(pad);
      if (type === 'x') pax = parsePax(body);
      if (type === 'L') longName = body.replace(/\0.*$/s, '');
      if (type === 'K') longLink = body.replace(/\0.*$/s, '');
      continue;
    }
    const prefix = str(h, 345, 155);
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${str(h, 0, 100)}` : str(h, 0, 100));
    const linkName = pax.linkpath ?? longLink ?? str(h, 157, 100);
    pax = {}; longName = null; longLink = null;
    if (/^(\.\/?)?$/.test(name)) { await reader.drain(size + pad); continue; } /* "./" 根目录条目 */
    const full = safeJoin(root, name);
    if (!full) throw fail('ARCHIVE_UNSAFE', `archive entry escapes target: ${name}`, { exit: EXIT.VERIFY });
    if (type === '0' || type === '7') await writeEntry(reader, full, size, oct(h, 100, 8));
    else {
      await reader.drain(size);
      if (type === '5') await fs.mkdir(full, { recursive: true });
      if (type === '2') links.push({ kind: 'sym', full, target: linkName });
      if (type === '1') links.push({ kind: 'hard', full, target: safeJoin(root, linkName) });
    }
    await reader.drain(pad);
  }
}

/* ------------------------------------------------------------------ *
 *  zip：读中央目录（含 zip64），逐条目流式 inflate
 * ------------------------------------------------------------------ */
async function readAt(fh, pos, len) {
  const b = Buffer.alloc(len); await fh.read(b, 0, len, pos); return b;
}

async function zipDirectory(fh, fileSize) {
  const tailLen = Math.min(fileSize, 65_557);
  const tail = await readAt(fh, fileSize - tailLen, tailLen);
  const e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (e < 0) throw fail('ARCHIVE_INVALID', 'zip end-of-central-directory not found', { exit: EXIT.VERIFY });
  let count = tail.readUInt16LE(e + 10); let offset = tail.readUInt32LE(e + 16);
  if (offset === 0xffffffff || count === 0xffff) {
    const loc = tail.readBigUInt64LE(e - 20 + 8);
    const rec = await readAt(fh, Number(loc), 56);
    count = Number(rec.readBigUInt64LE(32)); offset = Number(rec.readBigUInt64LE(48));
  }
  return { count, offset };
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
  const { count, offset } = await zipDirectory(fh, fileSize);
  const entries = []; let pos = offset;
  for (let i = 0; i < count; i++) {
    const h = await readAt(fh, pos, 46);
    const nameLen = h.readUInt16LE(28); const extraLen = h.readUInt16LE(30); const commentLen = h.readUInt16LE(32);
    const tail = await readAt(fh, pos + 46, nameLen + extraLen);
    const entry = {
      name: tail.subarray(0, nameLen).toString('utf8'), method: h.readUInt16LE(10),
      csize: h.readUInt32LE(20), size: h.readUInt32LE(24), local: h.readUInt32LE(42),
      mode: (h.readUInt16LE(4) >> 8) === 3 ? h.readUInt32LE(38) >>> 16 : 0,
    };
    zip64Extra(tail.subarray(nameLen), entry);
    entries.push(entry); pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function unzipEntry(archive, fh, entry, full, links) {
  const lh = await readAt(fh, entry.local, 30);
  const start = entry.local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  /* 空文件（压缩长度 0）给一个空的异步流，读取器统一按 async iterable 消费 */
  const raw = entry.csize ? createReadStream(archive, { start, end: start + entry.csize - 1 }) : Readable.from([]);
  const body = entry.method === 8 ? raw.pipe(zlib.createInflateRaw()) : raw;
  if ((entry.mode & 0o170000) === 0o120000) {
    const chunks = []; for await (const c of body) chunks.push(c);
    links.push({ kind: 'sym', full, target: Buffer.concat(chunks).toString('utf8') });
    return;
  }
  await writeEntry(new Reader(body), full, entry.size, entry.mode);
}

async function unzip(archive, root, links, signal) {
  const fh = await fs.open(archive, 'r');
  try {
    for (const entry of await zipEntries(fh, (await fh.stat()).size)) {
      throwIfAborted(signal, 'extract');
      const full = safeJoin(root, entry.name);
      if (!full) throw fail('ARCHIVE_UNSAFE', `archive entry escapes target: ${entry.name}`, { exit: EXIT.VERIFY });
      if (entry.name.endsWith('/')) await fs.mkdir(full, { recursive: true });
      else await unzipEntry(archive, fh, entry, full, links);
    }
  } finally { await fh.close(); }
}

/* ------------------------------------------------------------------ *
 *  链接最后落地：符号链接不准指出 root；Windows 无权限时退化为复制
 * ------------------------------------------------------------------ */
async function materializeLinks(root, links) {
  for (const l of links) {
    await fs.mkdir(path.dirname(l.full), { recursive: true });
    const target = l.kind === 'hard' ? l.target : path.resolve(path.dirname(l.full), l.target);
    if (!target || !(target === root || target.startsWith(root + path.sep))) {
      throw fail('ARCHIVE_UNSAFE', `link escapes target: ${l.full}`, { exit: EXIT.VERIFY });
    }
    await fs.rm(l.full, { force: true, recursive: true });
    try {
      if (l.kind === 'hard') await fs.link(target, l.full);
      else await fs.symlink(l.target, l.full);
    } catch { await fs.cp(target, l.full, { recursive: true, dereference: true }).catch(() => {}); }
  }
}

async function systemTar(archive, root, signal) {
  const tar = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = await run(tar, ['-xf', archive, '-C', root], { timeoutMs: 30 * 60_000, signal });
  throwIfAborted(signal, 'extract');
  if (r.code !== 0) {
    throw fail('EXTRACT_FAILED', `system tar could not extract ${path.basename(archive)}: ${r.stderr.trim().slice(-400)}`, {
      exit: EXIT.ENV, fix: 'install xz/bzip2 support for tar (Linux: apt install xz-utils bzip2), then retry',
    });
  }
}

async function extractInto(archive, root, signal) {
  const name = archive.toLowerCase(); const links = [];
  if (name.endsWith('.zip')) await unzip(archive, root, links, signal);
  else if (/\.(tar\.gz|tgz)$/.test(name)) await untar(createReadStream(archive).pipe(zlib.createGunzip()), root, links, signal);
  /* .tar.zst 与裸 .zst（实为 zstd 压缩的 tar，如 Silicon Labs 核心）：Node 22.15+ 进程内解，否则交系统 tar */
  else if (/\.(tar\.)?zst$/.test(name) && zlib.createZstdDecompress) await untar(createReadStream(archive).pipe(zlib.createZstdDecompress()), root, links, signal);
  else if (name.endsWith('.tar')) await untar(createReadStream(archive), root, links, signal);
  else if (/\.(tar\.(bz2|xz|zst)|tbz2|txz|zst)$/.test(name)) await systemTar(archive, root, signal);
  else throw fail('ARCHIVE_UNSUPPORTED', `unsupported archive format: ${path.basename(archive)}`, { exit: EXIT.ENV });
  await materializeLinks(root, links);
}

/** 解包到 destDir（原子提升）；归档只有一个顶层目录时剥掉它，与 Arduino 约定一致。 */
export async function extractArchive(archive, destDir, { signal } = {}) {
  const staging = stagingPath(destDir);
  await rmrf(staging); await fs.mkdir(staging, { recursive: true });
  try {
    await extractInto(archive, path.resolve(staging), signal);
    throwIfAborted(signal, 'extract');
    const top = (await fs.readdir(staging, { withFileTypes: true })).filter((e) => !e.name.startsWith('._') && e.name !== '__MACOSX');
    const src = top.length === 1 && top[0].isDirectory() ? path.join(staging, top[0].name) : staging;
    await rmrf(destDir); await fs.mkdir(path.dirname(destDir), { recursive: true });
    await renameRetry(src, destDir);
  } finally { await rmrf(staging); }
}
