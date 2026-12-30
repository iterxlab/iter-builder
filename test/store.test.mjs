/**
 * [INPUT]: 依赖 src/store/{indexes,hosts,download,extract,install}.mjs、src/arduino/context.mjs、src/context.mjs、core/fsx 的锁，node:zlib 现场造 tar.gz / zip 夹具，假 fetch。
 * [OUTPUT]: 版本比较、宿主回退、校验和格式、零依赖解包（含 PAX 字节长度、符号链接、可执行位、路径穿越拒绝）、取消中的下载（及时 ABORTED、不留 .part/锁）、
 *           整文件流式哈希校验零二次读盘与 206 续传 / 416 回退 hashFile 复验、断点续传（镜像中断由下一个源 Range 接续、全部源网络失败保留 .part 下次续、校验不符作废）、HTTP 429/408 重试与 404 不重试、内部超时格式化为 timed out、
 *           ensureTools / ensureReferencedTools 多工具受控并发安装与去重、
 *           锁回收（死进程的锁与暂存被回收、活进程的锁照常阻塞并以 STORE_LOCK_BUSY 失败、等锁可取消、回收不会放进两个持有者）的回归。
 * [POS]: test 的供应链测试；保证装进来的字节是对的、落点是安全的。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { download, parseChecksum } from '../src/store/download.mjs';
import { extractArchive } from '../src/store/extract.mjs';
import { pickSystem } from '../src/store/hosts.mjs';
import { compareVersions } from '../src/store/indexes.mjs';
import { ensureTools, TOOL_CONCURRENCY } from '../src/store/install.mjs';
import { ensureReferencedTools, resolveBoard } from '../src/arduino/context.mjs';
import { createContext } from '../src/context.mjs';
import { satisfiesVersion } from '../src/store/libraries.mjs';
import { candidates, mirrorMode } from '../src/core/mirror.mjs';
import { stagingPath, withLock } from '../src/core/fsx.mjs';

/* ---- 夹具：极简 ustar 写入器与 zip 写入器 ---- */
function tarEntry(name, body, { type = '0', mode = 0o644, link = '' } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0); h.write(mode.toString(8).padStart(7, '0'), 100); h.write('0000000', 108); h.write('0000000', 116);
  h.write(body.length.toString(8).padStart(11, '0'), 124); h.write('00000000000', 136);
  h.write(type, 156); h.write(link, 157); h.write('ustar', 257); h.write('00', 263);
  h.fill(' ', 148, 156);
  const sum = h.reduce((a, b) => a + b, 0);
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const tarball = (entries) => zlib.gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

function zipball(files) {
  const locals = []; const central = []; let offset = 0;
  for (const item of files) {
    const [name, text, opts = {}] = item;
    const method = opts.method ?? 8;
    const data = Buffer.isBuffer(text) ? text : Buffer.from(text);
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const n = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, comp); central.push(ch, n); offset += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(central); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

async function tmp() { return fs.mkdtemp(path.join(os.tmpdir(), 'iterb-test-')); }

test('compareVersions orders numerically with prereleases below releases', () => {
  assert.ok(compareVersions('1.8.10', '1.8.9') > 0);
  assert.ok(compareVersions('3.0.0-rc1', '3.0.0') < 0);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
});

test('pickSystem prefers native builds then falls back (Rosetta / WoW64)', () => {
  const systems = [{ host: 'x86_64-apple-darwin' }, { host: 'i686-mingw32' }, { host: 'x86_64-pc-linux-gnu' }];
  assert.equal(pickSystem(systems, 'darwin-arm64').host, 'x86_64-apple-darwin');
  assert.equal(pickSystem(systems, 'win32-x64').host, 'i686-mingw32');
  assert.equal(pickSystem(systems, 'linux-x64').host, 'x86_64-pc-linux-gnu');
  assert.equal(pickSystem(systems, 'linux-arm64'), null);
  assert.equal(pickSystem([{ host: '*' }], 'linux-arm64').host, '*');
});

test('parseChecksum accepts SHA-256 and rejects unknown formats', () => {
  assert.deepEqual(parseChecksum('SHA-256:ABCD'), { algo: 'sha256', hex: 'abcd' });
  assert.throws(() => parseChecksum('CRC:1234'), { code: 'CHECKSUM_UNSUPPORTED' });
});

test('tar.gz: strips single root, keeps exec bit and symlinks', async () => {
  const dir = await tmp();
  const archive = path.join(dir, 'a.tar.gz');
  await fs.writeFile(archive, tarball([
    tarEntry('pkg/', Buffer.alloc(0), { type: '5' }),
    tarEntry('pkg/bin/tool', Buffer.from('#!/bin/sh\n'), { mode: 0o755 }),
    tarEntry('pkg/lib/a.txt', Buffer.from('hello')),
    tarEntry('pkg/lib/b.txt', Buffer.alloc(0), { type: '2', link: 'a.txt' }),
  ]));
  const dest = path.join(dir, 'out');
  await extractArchive(archive, dest);
  assert.equal(await fs.readFile(path.join(dest, 'lib/b.txt'), 'utf8'), 'hello');
  if (process.platform !== 'win32') assert.ok((await fs.stat(path.join(dest, 'bin/tool'))).mode & 0o100);
});

test('tar.gz: path traversal and escaping links are rejected', async () => {
  const dir = await tmp();
  const evil = path.join(dir, 'e.tar.gz');
  await fs.writeFile(evil, tarball([tarEntry('../escape.txt', Buffer.from('x'))]));
  await assert.rejects(extractArchive(evil, path.join(dir, 'o1')), { code: 'ARCHIVE_UNSAFE' });
  const link = path.join(dir, 'l.tar.gz');
  await fs.writeFile(link, tarball([tarEntry('pkg/x', Buffer.alloc(0), { type: '2', link: '../../etc/passwd' })]));
  await assert.rejects(extractArchive(link, path.join(dir, 'o2')), { code: 'ARCHIVE_UNSAFE' });
});

test('tar: PAX records use UTF-8 byte lengths and the same path checks as regular entries', async (t) => {
  const dir = await tmp();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const archive = path.join(dir, 'pax.tar.gz');
  const dest = path.join(dir, 'out');
  const extract = async (record) => {
    await fs.writeFile(archive, tarball([
      tarEntry('PaxHeader', Buffer.from(record), { type: 'x' }),
      tarEntry('fallback', Buffer.from('ok')),
    ]));
    return extractArchive(archive, dest);
  };
  const name = '板'.repeat(40) + '.txt';
  await extract('18 comment=中文\n138 path=pkg/' + name + '\n');
  assert.equal(await fs.readFile(path.join(dest, name), 'utf8'), 'ok');
  for (const record of ['0 path=a\n', '-1 path=a\n', '+12 path=ab\n', '999 path=a\n', '10 path=a!']) {
    await assert.rejects(extract(record), { code: 'ARCHIVE_INVALID' });
  }
  for (const record of ['13 path=..\\a\n', '13 path=C:\\a\n', '17 path=\\\\host\\x\n']) {
    await assert.rejects(extract(record), { code: 'ARCHIVE_UNSAFE' });
  }
  assert.equal(await fs.readFile(path.join(dest, name), 'utf8'), 'ok');
});

test('zip: deflate entries extract with the root stripped', async () => {
  const dir = await tmp();
  const archive = path.join(dir, 'a.zip');
  await fs.writeFile(archive, zipball([['root/x/y.txt', 'zip-ok'], ['root/z.txt', 'z']]));
  const dest = path.join(dir, 'out');
  await extractArchive(archive, dest);
  assert.equal(await fs.readFile(path.join(dest, 'x/y.txt'), 'utf8'), 'zip-ok');
});

test('zip: streaming extraction handles large (>1 MiB compressed) deflate and stored entries without losing bytes', async () => {
  const dir = await tmp();
  const archive = path.join(dir, 'large.zip');
  // Incompressible >1 MiB payloads force unzipEntry() down the streaming writeEntry path (csize > SMALL_ZIP_BYTES)
  const deflatePayload = randomBytes(1200 * 1024);
  const storedPayload = randomBytes(1100 * 1024);
  await fs.writeFile(archive, zipball([
    ['root/bin/large-deflate.bin', deflatePayload, { method: 8 }],
    ['root/bin/large-stored.bin', storedPayload, { method: 0 }],
    ['root/small.txt', 'ok'],
  ]));
  const dest = path.join(dir, 'out');
  await extractArchive(archive, dest);
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');
  assert.equal(sha(await fs.readFile(path.join(dest, 'bin/large-deflate.bin'))), sha(deflatePayload));
  assert.equal(sha(await fs.readFile(path.join(dest, 'bin/large-stored.bin'))), sha(storedPayload));
  assert.equal(await fs.readFile(path.join(dest, 'small.txt'), 'utf8'), 'ok');
});

test('library version constraints: >= < ^ ~ and combinations', () => {
  assert.ok(satisfiesVersion('0.4.3', '>=0.4.2'));
  assert.ok(!satisfiesVersion('0.4.1', '>=0.4.2'));
  assert.ok(satisfiesVersion('1.9.0', '^1.2') && !satisfiesVersion('2.0.0', '^1.2'));
  assert.ok(satisfiesVersion('1.2.9', '~1.2') && !satisfiesVersion('1.3.0', '~1.2'));
  assert.ok(satisfiesVersion('1.5.0', '>=1.0 <2.0') && !satisfiesVersion('2.1.0', '>=1.0, <2.0'));
  assert.ok(satisfiesVersion('1.0.0', '1.0.0'));
});

test('mirror candidates: org sha256 mirror, then CN rule, then upstream', () => {
  const env = { ITERB_MIRROR: 'cn', ITERB_MIRRORS: 'https://m.example.com/x/' };
  const url = 'https://github.com/espressif/arduino-esp32/releases/download/3.3.12/esptool.zip';
  assert.deepEqual(candidates(url, { env, algo: 'sha256', hex: 'ab', fileName: 'esptool.zip' }), [
    'https://m.example.com/x/sha256/ab/esptool.zip',
    'https://dl.espressif.cn/github_assets/espressif/arduino-esp32/releases/download/3.3.12/esptool.zip',
    url,
  ]);
  assert.deepEqual(candidates('https://downloads.arduino.cc/a.tar.bz2', { env: { ITERB_MIRROR: 'off' } }), ['https://downloads.arduino.cc/a.tar.bz2']);
  assert.equal(mirrorMode({ ITERB_MIRROR: 'off', LANG: 'zh_CN.UTF-8' }), 'off');
  assert.equal(mirrorMode({ LANG: 'zh_CN.UTF-8' }), 'cn');
});

/* ---- 取消与锁：宿主取消要及时停下并清干净；死进程的锁可回收，活进程的锁照常阻塞 ---- */
const quietLog = { step() {}, info() {}, progress() {}, done() {}, verbose() {} };

async function deadPid() {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', '0']);
  await new Promise((resolve) => child.on('exit', resolve));
  return child.pid;
}

test('a cancelled download rejects at once with ABORTED and leaves no .part or lock behind', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-abort-'));
  const env = { ITERB_HOME: home, ITERB_MIRROR: 'off' };
  /* 服务器先给一块，然后一直不结束：只有取消能让它停下 */
  const fetch = async (url, { signal }) => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(1024)); signal.addEventListener('abort', () => c.error(signal.reason), { once: true }); },
  }), { status: 200, headers: { 'content-length': '4096' } });
  const ac = new AbortController();
  const item = { url: 'https://example.invalid/x.tar.gz', checksum: `SHA-256:${'ab'.repeat(32)}`, fileName: 'x.tar.gz' };
  setTimeout(() => ac.abort('user-stop'), 50);
  const started = Date.now();
  await assert.rejects(download(item, { env, log: quietLog, fetch, signal: ac.signal }), (e) => e.code === 'ABORTED' && e.details.reason === 'user-stop');
  assert.ok(Date.now() - started < 5000, 'cancellation does not wait for the 30-minute timeout');
  const dir = path.join(home, 'downloads', `sha256-${'ab'.repeat(32)}`);
  assert.deepEqual(await fs.readdir(dir), [], 'no .part and no .lock left');
});

test('a lock held by a process that no longer exists is reclaimed, with its extract staging', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-lock-'));
  const dest = path.join(root, 'tool'); const pid = await deadPid();
  await fs.mkdir(`${dest}.lock`);
  await fs.writeFile(path.join(`${dest}.lock`, 'owner.json'), JSON.stringify({ pid, host: os.hostname(), id: 'dead' }));
  await fs.mkdir(stagingPath(dest, pid));
  const started = Date.now();
  assert.equal(await withLock(`${dest}.lock`, async () => 'ran', { waitMs: 60_000 }), 'ran');
  assert.ok(Date.now() - started < 5000, 'no waiting for the age-based expiry');
  assert.deepEqual((await fs.readdir(root)).sort(), [], 'lock and the dead process staging are both gone');
});

test('a lock held by a live process still blocks, then fails as a structured STORE_LOCK_BUSY', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-lock-'));
  const lock = path.join(root, 'tool.lock');
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), id: 'live' }));
  let ran = false;
  await assert.rejects(withLock(lock, async () => { ran = true; }, { waitMs: 300 }), (e) => e.code === 'STORE_LOCK_BUSY' && e.details.path === lock && e.details.pid === process.pid);
  assert.equal(ran, false);
  const ac = new AbortController(); setTimeout(() => ac.abort('user-stop'), 50);
  await assert.rejects(withLock(lock, async () => {}, { signal: ac.signal }), (e) => e.code === 'ABORTED', 'waiting for a lock is cancellable');
  assert.ok(await fs.stat(lock), 'the live holder keeps its lock');
});

test('two waiters on a reclaimed lock never run at the same time', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-lock-'));
  const lock = path.join(root, 'tool.lock');
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: await deadPid(), host: os.hostname(), id: 'dead' }));
  let inside = 0; let most = 0;
  const work = () => withLock(lock, async () => { inside++; most = Math.max(most, inside); await new Promise((r) => setTimeout(r, 100)); inside--; });
  await Promise.all([work(), work(), work()]);
  assert.equal(most, 1);
});

/* ---- 断点续传：.part 属于校验和，换源与下次调用都接着续；校验不符才作废 ---- */
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
const BODY = Buffer.from('0123456789abcdef'.repeat(64));
const HALF = BODY.length / 2;

/* 只给前半段就断流的响应 */
const brokenHalf = () => new Response(new ReadableStream({
  start(c) { c.enqueue(new Uint8Array(BODY.subarray(0, HALF))); setTimeout(() => c.error(new Error('connection reset')), 30); },
}), { status: 200, headers: { 'content-length': String(BODY.length) } });

/* 认 Range 的健康源 */
function healthy(ranges) {
  return (headers) => {
    const m = /^bytes=(\d+)-$/.exec(headers?.Range ?? '');
    ranges.push(m ? Number(m[1]) : 0);
    if (!m) return new Response(BODY, { status: 200, headers: { 'content-length': String(BODY.length) } });
    const rest = BODY.subarray(Number(m[1]));
    return new Response(rest, { status: 206, headers: { 'content-length': String(rest.length) } });
  };
}

test('a mirror that breaks mid-way hands its .part to the next source, which resumes with Range', async () => {
  const home = await tmp();
  const env = { ITERB_HOME: home, ITERB_MIRROR: 'cn' };
  const url = 'https://github.com/espressif/x/releases/download/v1/x.bin';
  const ranges = []; const official = healthy(ranges); let mirrorCalls = 0;
  const fetch = async (u, { headers }) => {
    if (u.startsWith('https://dl.espressif.cn/')) return mirrorCalls++ === 0 ? brokenHalf() : new Response('busy', { status: 503 });
    return official(headers);
  };
  const item = { url, checksum: `SHA-256:${sha256hex(BODY)}`, fileName: 'x.bin' };
  const dest = await download(item, { env, log: quietLog, fetch });
  assert.deepEqual(await fs.readFile(dest), BODY);
  assert.deepEqual(ranges, [HALF], 'the official source only sent what the mirror had not');
});

test('when every source fails on the network the .part stays, and the next call resumes it', async () => {
  const home = await tmp();
  const env = { ITERB_HOME: home, ITERB_MIRROR: 'off' };
  const item = { url: 'https://example.invalid/y.bin', checksum: `SHA-256:${sha256hex(BODY)}`, fileName: 'y.bin' };
  let calls = 0;
  const flaky = async () => (calls++ === 0 ? brokenHalf() : new Response('down', { status: 503 }));
  await assert.rejects(download(item, { env, log: quietLog, fetch: flaky }), (e) => e.code === 'DOWNLOAD_FAILED');
  const part = path.join(home, 'downloads', `sha256-${sha256hex(BODY)}`, 'y.bin.part');
  assert.equal((await fs.stat(part)).size, HALF, 'the half that arrived is kept');
  const ranges = []; const ok = healthy(ranges);
  const dest = await download(item, { env, log: quietLog, fetch: async (u, { headers }) => ok(headers) });
  assert.deepEqual(await fs.readFile(dest), BODY);
  assert.deepEqual(ranges, [HALF], 'the second call asked only for the missing bytes');
});

test('bytes that do not match the checksum are discarded, not resumed', async () => {
  const home = await tmp();
  const env = { ITERB_HOME: home, ITERB_MIRROR: 'off' };
  const item = { url: 'https://example.invalid/z.bin', checksum: `SHA-256:${sha256hex(BODY)}`, fileName: 'z.bin' };
  const wrong = Buffer.alloc(BODY.length, 7);
  await assert.rejects(download(item, { env, log: quietLog, fetch: async () => new Response(wrong, { status: 200 }) }), (e) => e.code === 'CHECKSUM_MISMATCH');
  assert.deepEqual(await fs.readdir(path.join(home, 'downloads', `sha256-${sha256hex(BODY)}`)), [], 'no .part left to splice onto');
});

test('download verifies full-file stream in one pass and still falls back to hashFile on 206 resume and 416', async () => {
  const home = await tmp();
  const env = { ITERB_HOME: home, ITERB_MIRROR: 'off' };
  const hex = sha256hex(BODY);
  const item = { url: 'https://example.invalid/full.bin', checksum: `SHA-256:${hex}`, fileName: 'full.bin' };

  /* 1) 分块整文件下载：流式哈希校验通过，且 progress 收到完整字节数 */
  const chunks = [BODY.subarray(0, 200), BODY.subarray(200, 700), BODY.subarray(700)];
  const progress = [];
  const log = { ...quietLog, progress: (label, got, total) => progress.push([label, got, total]) };
  const dest = await download(item, {
    env, log,
    fetch: async () => new Response(new ReadableStream({
      start(c) { for (const ch of chunks) c.enqueue(new Uint8Array(ch)); c.close(); },
    }), { status: 200, headers: { 'content-length': String(BODY.length) } }),
  });
  assert.deepEqual(await fs.readFile(dest), BODY);
  assert.equal(progress.at(-1)[1], BODY.length);

  /* 2) 损坏的前半截 .part + 206 续传：仍走 hashFile 复验并检出前半截篡改 */
  const home2 = await tmp();
  const env2 = { ITERB_HOME: home2, ITERB_MIRROR: 'off' };
  const partDir = path.join(home2, 'downloads', `sha256-${hex}`);
  await fs.mkdir(partDir, { recursive: true });
  await fs.writeFile(path.join(partDir, 'full.bin.part'), Buffer.alloc(HALF, 0x55));
  await assert.rejects(download(item, {
    env: env2, log: quietLog,
    fetch: async (_u, { headers }) => {
      assert.equal(headers.Range, `bytes=${HALF}-`);
      return new Response(BODY.subarray(HALF), { status: 206, headers: { 'content-length': String(BODY.length - HALF) } });
    },
  }), (e) => e.code === 'CHECKSUM_MISMATCH');
  assert.deepEqual(await fs.readdir(partDir), [], 'corrupted resumed .part is removed');

  /* 3) 416 已完整 .part：仍走 hashFile 复验 */
  await fs.writeFile(path.join(partDir, 'full.bin.part'), BODY);
  const dest416 = await download(item, {
    env: env2, log: quietLog,
    fetch: async () => new Response(null, { status: 416 }),
  });
  assert.deepEqual(await fs.readFile(dest416), BODY);

  /* 4) 子进程监控 fs.createReadStream：整文件流式校验 0 次重读，206 续传与 416 各 1 次重读 */
  const dlUrl = pathToFileURL(path.resolve('src/store/download.mjs')).href;
  const spyHome = await tmp();
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import fsSync from 'node:fs';
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    let readCount = 0;
    const orig = fsSync.createReadStream;
    fsSync.createReadStream = function(...args) { readCount++; return orig.apply(this, args); };
    syncBuiltinESMExports();
    const { download } = await import(${JSON.stringify(dlUrl)});
    const body = Buffer.from(${JSON.stringify(BODY.toString('base64'))}, 'base64');
    const hex = ${JSON.stringify(hex)};
    const half = ${HALF};
    const log = { step() {}, info() {}, progress() {}, done() {}, verbose() {} };
    const envA = { ITERB_HOME: path.join(${JSON.stringify(spyHome)}, 'a'), ITERB_MIRROR: 'off' };
    await download({ url: 'https://example.invalid/a.bin', checksum: 'SHA-256:' + hex, fileName: 'a.bin' }, {
      env: envA, log, fetch: async () => new Response(body, { status: 200, headers: { 'content-length': String(body.length) } }),
    });
    const fullReads = readCount;
    const envB = { ITERB_HOME: path.join(${JSON.stringify(spyHome)}, 'b'), ITERB_MIRROR: 'off' };
    const dirB = path.join(envB.ITERB_HOME, 'downloads', 'sha256-' + hex);
    await fs.mkdir(dirB, { recursive: true });
    await fs.writeFile(path.join(dirB, 'b.bin.part'), body.subarray(0, half));
    await download({ url: 'https://example.invalid/b.bin', checksum: 'SHA-256:' + hex, fileName: 'b.bin' }, {
      env: envB, log, fetch: async () => new Response(body.subarray(half), { status: 206, headers: { 'content-length': String(body.length - half) } }),
    });
    const resumeReads = readCount - fullReads;
    const envC = { ITERB_HOME: path.join(${JSON.stringify(spyHome)}, 'c'), ITERB_MIRROR: 'off' };
    const dirC = path.join(envC.ITERB_HOME, 'downloads', 'sha256-' + hex);
    await fs.mkdir(dirC, { recursive: true });
    await fs.writeFile(path.join(dirC, 'c.bin.part'), body);
    await download({ url: 'https://example.invalid/c.bin', checksum: 'SHA-256:' + hex, fileName: 'c.bin' }, {
      env: envC, log, fetch: async () => new Response(null, { status: 416 }),
    });
    const r416Reads = readCount - fullReads - resumeReads;
    process.stdout.write(JSON.stringify({ fullReads, resumeReads, r416Reads }));
  `]);
  assert.deepEqual(JSON.parse(stdout), { fullReads: 0, resumeReads: 1, r416Reads: 1 });
});

test('ensureTools and ensureReferencedTools download independent tools with bounded concurrency', async () => {
  const home = await tmp();
  const archives = new Map();
  const indexUrl = 'https://fake.test/tools_index.json';
  const baseUrl = 'https://fake.test/dl/';
  const makeArchive = (fileName, files) => {
    const bytes = tarball(files.map(([n, t]) => tarEntry(n, Buffer.from(t))));
    archives.set(fileName, bytes);
    return { url: baseUrl + fileName, archiveFileName: fileName, checksum: `SHA-256:${sha256hex(bytes)}`, size: String(bytes.length) };
  };
  const toolNames = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'];
  const platform = makeArchive('plat-1.0.0.tar.gz', [
    ['plat/boards.txt', 'b.name=B\nb.build.core=arduino\n'],
    ['plat/platform.txt', `${toolNames.map((n, i) => `recipe.step${i}.pattern="{runtime.tools.${n}.path}/bin/${n}"`).join('\n')}\n`],
  ]);
  const index = {
    packages: [{
      name: 'fake', maintainer: 'test',
      platforms: [{
        name: 'Fake', architecture: 'fake', version: '1.0.0', ...platform,
        toolsDependencies: toolNames.map((name) => ({ packager: 'fake', name, version: '1.0.0' })),
      }],
      tools: toolNames.map((name) => ({
        name, version: '1.0.0',
        systems: [{ host: '*', ...makeArchive(`fake-${name}-1.0.0.tar.gz`, [[`${name}/ok.txt`, name]]) }],
      })),
    }],
  };
  let active = 0; let peak = 0; const fetched = [];
  const fetch = async (url) => {
    if (url === indexUrl) return Response.json(index);
    if (!url.startsWith(baseUrl)) return new Response('not found', { status: 404 });
    const fileName = url.slice(baseUrl.length);
    if (!archives.has(fileName)) return new Response('not found', { status: 404 });
    active++; peak = Math.max(peak, active);
    try {
      await new Promise((r) => setTimeout(r, 60));
      fetched.push(fileName);
      return new Response(archives.get(fileName), { status: 200, headers: { 'content-length': String(archives.get(fileName).length) } });
    } finally { active--; }
  };
  const events = [];
  const ctx = await createContext({
    env: { ITERB_HOME: home, ITERB_INDEXES: indexUrl, ITERB_MIRROR: 'off', ITERB_REUSE_ARDUINO: '0' },
    onEvent: (e) => events.push(e), fetch,
  });
  const board = await resolveBoard(ctx, 'fake:fake:b', { version: '1.0.0' });
  const keys = board.props.keys().filter((k) => k.startsWith('recipe.'));
  const installed = await ensureReferencedTools(ctx, board, keys);
  assert.deepEqual(installed.map((t) => t.name), toolNames, 'order of referenced tools is preserved');
  assert.ok(peak >= 2 && peak <= TOOL_CONCURRENCY, `expected 2 <= peak(${peak}) <= ${TOOL_CONCURRENCY}`);
  for (const name of toolNames) {
    assert.ok(!board.props.get(`runtime.tools.${name}.path`).startsWith('<<iterb-tool:'));
    assert.ok(events.some((e) => e.type === 'progress' && e.label === `fake-${name}-1.0.0.tar.gz`));
  }
  /* 同批内重复依赖自动去重且保持返回长度与顺序 */
  const dup = await ensureTools(ctx, [
    { packager: 'fake', name: 't1', version: '1.0.0' },
    { packager: 'fake', name: 't1', version: '1.0.0' },
    { packager: 'fake', name: 't2', version: '1.0.0' },
  ]);
  assert.equal(dup.length, 3);
  assert.equal(dup[0].dir, dup[1].dir);
  assert.equal(dup[2].name, 't2');
});

test('download retries HTTP 429/408, does not retry 404, and formats internal ABORT_ERR as timed out', async () => {
  const home = await tmp();
  const env = { ITERB_HOME: home, ITERB_MIRROR: 'off', ITERB_RETRY_BASE_MS: '0' };
  const hex = sha256hex(BODY);
  const item = { url: 'https://example.invalid/retry429.bin', checksum: `SHA-256:${hex}`, fileName: 'retry429.bin' };
  let calls = 0;
  const dest = await download(item, {
    env, log: quietLog,
    fetch: async () => {
      calls++;
      if (calls === 1) return new Response('rate limited', { status: 429 });
      if (calls === 2) return new Response('request timeout', { status: 408 });
      return new Response(BODY, { status: 200, headers: { 'content-length': String(BODY.length) } });
    },
  });
  assert.deepEqual(await fs.readFile(dest), BODY);
  assert.equal(calls, 3, '429 and 408 are both retried');

  /* 404 不重试 */
  const item404 = { url: 'https://example.invalid/missing.bin', checksum: `SHA-256:${'11'.repeat(32)}`, fileName: 'missing.bin' };
  let calls404 = 0;
  await assert.rejects(download(item404, {
    env, log: quietLog,
    fetch: async () => { calls404++; return new Response('not found', { status: 404 }); },
  }), (e) => e.code === 'DOWNLOAD_FAILED' && /HTTP 404/.test(e.message));
  assert.equal(calls404, 1);

  /* 内部超时 / Electron ABORT_ERR（调用方未取消）：重试 3 次，报 timed out 而非 The operation was aborted */
  const itemTimeout = { url: 'https://example.invalid/slow.bin', checksum: `SHA-256:${'22'.repeat(32)}`, fileName: 'slow.bin' };
  let callsTimeout = 0;
  await assert.rejects(download(itemTimeout, {
    env, log: quietLog,
    fetch: async () => {
      callsTimeout++;
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    },
  }), (e) => {
    assert.equal(e.code, 'DOWNLOAD_FAILED');
    assert.match(e.message, /timed out/i);
    assert.doesNotMatch(e.message, /The operation was aborted/);
    return true;
  });
  assert.equal(callsTimeout, 3);
});
