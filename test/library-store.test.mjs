/**
 * [INPUT]: store/libraries、arduino/libraries、build/index、api、test/fake-platform；本地 tar 与 gzip 索引夹具、假 fetch，不联网。
 * [OUTPUT]: 多版本并存、精确/空锁、旧布局迁移与恢复、同版本并发安装与独立取消、库索引流式下载/空闲超时/瞬时重试/Electron ABORT_ERR 诊断/镜像失败记录/冷缓存并发去重，以及已校验 archive 与 build lockedLibraryArchives 跳过库索引的直连快路径回归。
 * [POS]: 版本化库仓库、库索引韧性与项目视图的离线验收。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { sha256, writeJsonAtomic } from '../src/core/fsx.mjs';
import { installLibrary, libraryCommand, parseLibraryPins, storeLibraries, storeView } from '../src/store/libraries.mjs';
import { createResolver, scanLibraries } from '../src/arduino/libraries.mjs';
import { collectGarbage } from '../src/store/gc.mjs';
import { build } from '../src/build/index.mjs';
import { lib } from '../src/api.mjs';
import { fakeContext, FQBN } from './fake-platform.mjs';

function tar(files) {
  return Buffer.concat([...Object.entries(files).map(([name, text]) => {
    const data = Buffer.from(text); const header = Buffer.alloc(512);
    header.write(`lib/${name}`); header.write('0000644', 100); header.write('0000000', 108); header.write('0000000', 116);
    header.write(data.length.toString(8).padStart(11, '0'), 124); header.write('00000000000', 136);
    header.write('0', 156); header.write('ustar', 257); header.write('00', 263); header.fill(' ', 148, 156);
    header.write(`${header.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
    return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)]);
  }), Buffer.alloc(1024)]);
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-libstore-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archives = new Map(); let fetches = 0;
  const entries = ['1.0.0', '2.0.0'].map((version) => {
    const bytes = tar({ 'library.properties': `name=Test Lib\nversion=${version}\narchitectures=*\n`, 'Test.h': `#define TEST_VERSION ${version[0]}\n` });
    const url = `https://fixture.invalid/test-${version}.tar`; archives.set(url, bytes);
    return { version, url, fileName: `test-${version}.tar`, size: bytes.length, checksum: `SHA-256:${sha256(bytes)}`, dependencies: [] };
  });
  await writeJsonAtomic(path.join(root, 'indexes/libraries.json'), { byName: { 'Test Lib': entries } });
  const ctx = { env: { ITERB_HOME: root, ITERB_MIRROR: 'off' }, cfg: { reuseArduino: false }, log: { step() {}, info() {}, progress() {}, done() {} },
    fetch: async (url) => { fetches++; assert.ok(archives.has(String(url)), 'only fixture archives may be fetched'); return new Response(archives.get(String(url))); } };
  return { root, ctx, fetches: () => fetches };
}

test('pins require exact versions, reject conflicting versions and distinguish absent from empty locks', () => {
  assert.equal(parseLibraryPins(undefined), null);
  assert.deepEqual(parseLibraryPins([]), []);
  for (const item of ['Test Lib', 'Test Lib@>=1', 'Test Lib@*', 'Test Lib@', { name: 'Test Lib', version: 1 }]) {
    assert.throws(() => parseLibraryPins([item]), { code: 'USAGE' });
  }
  assert.throws(() => parseLibraryPins(['Test Lib@1.0', 'test_lib@2.0']), { code: 'USAGE' });
  assert.deepEqual(parseLibraryPins(['Test Lib@1.0', 'test_lib@1.0.0']), [{ name: 'Test Lib', version: '1.0' }]);
});

test('projects A/B/A select their own versions, and an empty lock hides all global libraries', async (t) => {
  const f = await fixture(t);
  const first = await installLibrary(f.ctx, 'Test Lib@1.0');
  const original = await fs.readFile(path.join(first.dir, 'Test.h'));
  await installLibrary(f.ctx, 'Test Lib@2.0.0');
  const entries = await storeLibraries(f.ctx);
  assert.deepEqual(entries.map((l) => l.version), ['1.0.0', '2.0.0']);
  for (const version of ['1.0.0', '2.0.0', '1.0.0']) {
    const view = storeView(entries, parseLibraryPins([`Test Lib@${version}`]));
    assert.deepEqual(view.missing, []);
    const libs = await scanLibraries([{ entries: view.libraries.map((e) => ({ dir: e.dir, folder: e.folder })), priority: 300 }]);
    const selected = createResolver(libs, 'avr').resolve('Test.h');
    assert.equal(selected.version, version);
    assert.equal(selected.dirName, 'Test_Lib', 'the object directory is the library name, not its version');
  }
  assert.deepEqual(await fs.readFile(path.join(first.dir, 'Test.h')), original);
  assert.equal(storeView(entries, null).libraries[0].version, '2.0.0');
  assert.deepEqual(storeView(entries, []), { libraries: [], missing: [] });
  assert.deepEqual(storeView(entries, [{ name: 'Test Lib', version: '3.0.0' }]).missing, [{ name: 'Test Lib', version: '3.0.0' }]);
  assert.equal(storeView([{ ...entries[0], version: '2.0.0' }], [{ name: 'Test Lib', version: '1.0.0' }]).missing.length, 1,
    'a version directory whose metadata disagrees cannot satisfy a project pin');
  assert.equal(f.fetches(), 2);
});

test('legacy flat libraries and interrupted migrations recover offline, including loose versions', async (t) => {
  const f = await fixture(t);
  f.ctx.fetch = () => { throw new Error('migration must be offline'); };
  for (const [folder, version] of [['Legacy', '2.71'], ['Parked.migrate-99999999', '1.0']]) {
    const dir = path.join(f.root, 'libraries', folder); await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'library.properties'), `name=${folder.split('.')[0]}\nversion=${version}\n`);
    await fs.writeFile(path.join(dir, 'Keep.h'), 'preserved');
  }
  const [a, b] = await Promise.all([storeLibraries(f.ctx), storeLibraries(f.ctx)]);
  assert.equal(a.length, 2); assert.equal(b.length, 2);
  for (const e of a) assert.equal(await fs.readFile(path.join(e.dir, 'Keep.h'), 'utf8'), 'preserved');
  assert.equal(storeView(a, [{ name: 'Legacy', version: '2.71.0' }]).libraries.length, 1);
  assert.deepEqual((await fs.readdir(path.join(f.root, 'libraries'))).sort(), ['Legacy', 'Parked']);
});

test('simultaneous installs publish one complete version and waiting cancellation does not cancel the owner', async (t) => {
  const f = await fixture(t); const original = f.ctx.fetch;
  let release; const gate = new Promise((r) => { release = r; });
  let started; const ready = new Promise((r) => { started = r; });
  f.ctx.fetch = async (...args) => { started(); await gate; return original(...args); };
  const first = installLibrary(f.ctx, 'Test Lib@1.0.0'); await ready;
  const ac = new AbortController();
  const cancelled = installLibrary({ ...f.ctx, signal: ac.signal }, 'Test Lib@1.0.0');
  const rejection = assert.rejects(cancelled, { code: 'ABORTED' });
  ac.abort('cancel waiting project'); await rejection;
  const second = installLibrary(f.ctx, 'Test Lib@1.0.0');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.dir, b.dir); assert.equal(f.fetches(), 1);
  assert.equal((await storeLibraries(f.ctx)).length, 1);
  assert.deepEqual(await fs.readdir(path.dirname(a.dir)), ['1.0.0']);
});

test('a cancelled installing project releases its lock so another project can finish', async (t) => {
  const f = await fixture(t); const original = f.ctx.fetch;
  let started; const ready = new Promise((r) => { started = r; }); let calls = 0;
  f.ctx.fetch = async (url, opts) => {
    if (calls++ > 0) return original(url, opts);
    started();
    return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  };
  const ac = new AbortController();
  const first = installLibrary({ ...f.ctx, signal: ac.signal }, 'Test Lib@1.0.0');
  const rejected = assert.rejects(first, { code: 'ABORTED' }); await ready;
  const second = installLibrary(f.ctx, 'Test Lib@1.0.0');
  ac.abort('cancel owner'); await rejected;
  assert.equal((await second).version, '1.0.0');
  assert.equal((await storeLibraries(f.ctx)).length, 1);
});

test('garbage collection preserves published versions and migration data, only removing dead extraction and discovery cache', async (t) => {
  const f = await fixture(t);
  await installLibrary(f.ctx, 'Test Lib@1.0.0'); await installLibrary(f.ctx, 'Test Lib@2.0.0');
  const keep = ['libraries/Test_Lib/3.0.0.extract-' + process.pid, 'libraries/Legacy.migrate-99999999'];
  const remove = ['libraries/Test_Lib/4.0.0.extract-99999999', 'cache/discovery/key'];
  for (const dir of [...keep, ...remove]) {
    await fs.mkdir(path.join(f.root, dir), { recursive: true });
    await fs.writeFile(path.join(f.root, dir, 'keep.txt'), 'data');
  }
  await collectGarbage(f.ctx, { all: true });
  for (const dir of keep) assert.equal(await fs.readFile(path.join(f.root, dir, 'keep.txt'), 'utf8'), 'data');
  for (const dir of remove) await assert.rejects(fs.stat(path.join(f.root, dir)), { code: 'ENOENT' });
  for (const v of ['1.0.0', '2.0.0']) assert.ok(await fs.stat(path.join(f.root, 'libraries/Test_Lib', v, 'library.properties')));
});

/* ---- 库索引下载韧性、并发去重与已校验归档直连快路径 ---- */
const LIB_INDEX_URL = 'https://downloads.arduino.cc/libraries/library_index.json.gz';

function gzippedLibraryIndex(libraries) {
  return zlib.gzipSync(Buffer.from(JSON.stringify({ libraries }), 'utf8'));
}

function electronAbortErr() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

test('library index update retries Electron ABORT_ERR and throws structured INDEX_UNAVAILABLE instead of bare ABORT_ERR', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-libidx-err-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let attempts = 0;
  const ctx = {
    env: { ITERB_HOME: root, ITERB_MIRROR: 'off', ITERB_RETRY_BASE_MS: '0' },
    cfg: { reuseArduino: false },
    log: { step() {}, info() {}, progress() {}, done() {} },
    fetch: async () => { attempts++; throw electronAbortErr(); },
  };
  await assert.rejects(libraryCommand(ctx, ['update']), (e) => {
    assert.equal(e.code, 'INDEX_UNAVAILABLE');
    assert.ok(e.fix && e.fix.length > 0, 'fix hint must be present');
    assert.equal(e.details?.url, LIB_INDEX_URL);
    assert.ok(Array.isArray(e.details?.failed) && e.details.failed.length === 3, 'all 3 attempts recorded');
    assert.match(e.message, /timed out/i);
    assert.doesNotMatch(e.message, /The operation was aborted|ABORT_ERR/);
    return true;
  });
  assert.equal(attempts, 3);
});

test('library index update recovers from transient timeout/503 and reports streaming progress', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-libidx-ok-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const payload = gzippedLibraryIndex([
    { name: 'Alpha', version: '1.0.0', url: 'https://fixture.invalid/alpha.tar', archiveFileName: 'alpha.tar', checksum: 'SHA-256:00', size: 10, sentence: 'a', architectures: ['*'], dependencies: [] },
  ]);
  const mid = Math.max(1, Math.floor(payload.length / 2));
  const progress = [];
  let doneCalls = 0;
  let calls = 0;
  const ctx = {
    env: { ITERB_HOME: root, ITERB_MIRROR: 'off', ITERB_RETRY_BASE_MS: '0' },
    cfg: { reuseArduino: false },
    log: {
      step() {}, info() {},
      progress: (label, got, total) => progress.push({ label, got, total }),
      done: () => { doneCalls++; },
    },
    fetch: async () => {
      calls++;
      if (calls === 1) throw electronAbortErr();
      if (calls === 2) return new Response('busy', { status: 503 });
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(payload.subarray(0, mid)));
          c.enqueue(new Uint8Array(payload.subarray(mid)));
          c.close();
        },
      }), { status: 200, headers: { 'content-length': String(payload.length) } });
    },
  };
  const res = await libraryCommand(ctx, ['update']);
  assert.equal(res.libraries, 1);
  assert.equal(calls, 3);
  assert.ok(progress.length >= 2, 'streaming progress reported per chunk');
  assert.equal(progress[0].label, 'library_index.json.gz');
  assert.equal(progress.at(-1).got, payload.length);
  assert.equal(progress.at(-1).total, payload.length);
  assert.ok(doneCalls >= 1, 'log.done called after streaming');
});

test('library index update aborts stalled stream via stall timeout and retries to succeed', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-libidx-stall-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const payload = gzippedLibraryIndex([
    { name: 'Beta', version: '1.0.0', url: 'https://fixture.invalid/beta.tar', archiveFileName: 'beta.tar', checksum: 'SHA-256:00', size: 10, sentence: 'b', architectures: ['*'], dependencies: [] },
  ]);
  let calls = 0;
  const ctx = {
    env: { ITERB_HOME: root, ITERB_MIRROR: 'off', ITERB_RETRY_BASE_MS: '0', ITERB_LIBRARY_INDEX_STALL_MS: '60' },
    cfg: { reuseArduino: false },
    log: { step() {}, info() {}, progress() {}, done() {} },
    fetch: async () => {
      calls++;
      if (calls === 1) {
        return new Response(new ReadableStream({
          start(c) { c.enqueue(new Uint8Array([0x1f, 0x8b])); /* never closes: stalled */ },
        }), { status: 200, headers: { 'content-length': '1000' } });
      }
      return new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } });
    },
  };
  const res = await libraryCommand(ctx, ['update']);
  assert.equal(res.libraries, 1);
  assert.equal(calls, 2);
});

test('library index update cancels immediately with IterError ABORTED without retrying when caller aborts', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-libidx-abort-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ac = new AbortController();
  let calls = 0;
  let started;
  const ready = new Promise((r) => { started = r; });
  const ctx = {
    env: { ITERB_HOME: root, ITERB_MIRROR: 'off', ITERB_RETRY_BASE_MS: '0' },
    cfg: { reuseArduino: false },
    log: { step() {}, info() {}, progress() {}, done() {} },
    signal: ac.signal,
    fetch: async (_url, { signal }) => {
      calls++;
      started();
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(electronAbortErr()), { once: true });
      });
    },
  };
  const pending = libraryCommand(ctx, ['update']);
  await ready;
  ac.abort('user-cancelled');
  await assert.rejects(pending, (e) => e.code === 'ABORTED' && e.details?.reason === 'user-cancelled');
  assert.equal(calls, 1, 'caller abort must not retry');
});

test('concurrent installLibrary calls on a cold cache fetch library_index.json.gz only once', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-libidx-dedupe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archives = new Map();
  const entries = ['1.0.0', '2.0.0'].map((version) => {
    const bytes = tar({ 'library.properties': `name=Test Lib\nversion=${version}\narchitectures=*\n`, 'Test.h': `#define V ${version[0]}\n` });
    const url = `https://fixture.invalid/test-${version}.tar`;
    archives.set(url, bytes);
    return { name: 'Test Lib', version, url, archiveFileName: `test-${version}.tar`, checksum: `SHA-256:${sha256(bytes)}`, size: bytes.length, sentence: 't', architectures: ['*'], dependencies: [] };
  });
  const indexGz = gzippedLibraryIndex(entries);
  let indexFetches = 0;
  const ctx = {
    env: { ITERB_HOME: root, ITERB_MIRROR: 'off', ITERB_RETRY_BASE_MS: '0' },
    cfg: { reuseArduino: false },
    log: { step() {}, info() {}, progress() {}, done() {} },
    fetch: async (url) => {
      if (String(url) === LIB_INDEX_URL) {
        indexFetches++;
        await new Promise((r) => setTimeout(r, 40));
        return new Response(indexGz, { status: 200, headers: { 'content-length': String(indexGz.length) } });
      }
      return new Response(archives.get(String(url)), { status: 200 });
    },
  };
  const [a, b] = await Promise.all([
    installLibrary(ctx, 'Test Lib@1.0.0'),
    installLibrary(ctx, 'Test Lib@2.0.0'),
  ]);
  assert.equal(a.version, '1.0.0');
  assert.equal(b.version, '2.0.0');
  assert.equal(indexFetches, 1, 'cold cache index download is deduplicated across concurrent installs');
});

test('direct verified archive skips library_index.json.gz in installLibrary, api.lib, and build lockedLibraryArchives', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-direct-arch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bytes = tar({
    'library.properties': 'name=Direct Lib\nversion=1.2.3\narchitectures=*\n',
    'DirectLib.h': '#pragma once\n#define DIRECT_OK 1\n',
  });
  const archiveUrl = 'https://fixture.invalid/Direct_Lib-1.2.3.tar';
  const archive = { url: archiveUrl, checksum: `SHA-256:${sha256(bytes)}`, size: bytes.length, fileName: 'Direct_Lib-1.2.3.tar' };
  let indexFetches = 0;
  let archiveFetches = 0;
  const ctx = {
    env: { ITERB_HOME: root, ITERB_MIRROR: 'off' },
    cfg: { reuseArduino: false },
    log: { step() {}, info() {}, progress() {}, done() {} },
    fetch: async (url) => {
      if (String(url) === LIB_INDEX_URL) { indexFetches++; return new Response('should not fetch index', { status: 500 }); }
      assert.equal(String(url), archiveUrl);
      archiveFetches++;
      return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
    },
  };
  const installed = await installLibrary(ctx, 'Direct Lib@1.2.3', new Set(), { dependencies: false, archive });
  assert.equal(installed.name, 'Direct Lib');
  assert.equal(installed.version, '1.2.3');
  assert.equal(indexFetches, 0, 'installLibrary with archive must not request library_index.json.gz');
  assert.equal(archiveFetches, 1);
  assert.match(await fs.readFile(path.join(installed.dir, 'DirectLib.h'), 'utf8'), /DIRECT_OK/);

  /* api.lib 也支持透传 archive 选项 */
  const rootApi = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-direct-api-'));
  t.after(() => fs.rm(rootApi, { recursive: true, force: true }));
  const ctxApi = { ...ctx, env: { ITERB_HOME: rootApi, ITERB_MIRROR: 'off' } };
  const apiRes = await lib(ctxApi, ['install', 'Direct Lib@1.2.3'], { dependencies: false, archive });
  assert.equal(apiRes.version, '1.2.3');
  assert.equal(indexFetches, 0);

  /* build 经 lockedLibraryArchives 装锁定库并完成构建，0 次拉取库索引 */
  const buildRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-direct-build-'));
  t.after(() => fs.rm(buildRoot, { recursive: true, force: true }));
  const bctx = await fakeContext(buildRoot);
  const origFetch = bctx.fetch;
  bctx.fetch = async (url, opts) => {
    if (String(url) === LIB_INDEX_URL) { indexFetches++; throw new Error('unexpected library index fetch'); }
    if (String(url) === archiveUrl) { archiveFetches++; return new Response(bytes, { status: 200 }); }
    return origFetch(url, opts);
  };
  const sketchDir = path.join(buildRoot, 'sk');
  await fs.mkdir(sketchDir, { recursive: true });
  await fs.writeFile(path.join(sketchDir, 'sk.ino'), '#include <DirectLib.h>\nvoid setup() {}\nvoid loop() {}\n');
  const br = await build(bctx, {
    sketch: sketchDir,
    fqbn: FQBN,
    lockedLibraries: ['Direct Lib@1.2.3'],
    lockedLibraryArchives: { 'direct lib@1.2.3': archive },
  });
  assert.equal(indexFetches, 0, 'build with lockedLibraryArchives must not request library_index.json.gz');
  assert.ok(br.libraries.some((l) => l.name === 'Direct Lib' && l.version === '1.2.3'));
});

test('library index update records mirror failure, stops immediately on 404, retries bad gzip, and tolerates minimal log', async (t) => {
  /* 1) 镜像失败记录在 details.failed，404 永久错误不重试 */
  const root1 = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-libidx-404-'));
  t.after(() => fs.rm(root1, { recursive: true, force: true }));
  const seenUrls = [];
  const ctx1 = {
    env: { ITERB_HOME: root1, ITERB_MIRROR: 'off', ITERB_MIRRORS: 'https://mirror.invalid/m', ITERB_RETRY_BASE_MS: '0' },
    cfg: { reuseArduino: false },
    log: {},
    fetch: async (url) => {
      seenUrls.push(String(url));
      if (String(url).startsWith('https://mirror.invalid/')) return new Response('down', { status: 503 });
      return new Response('missing', { status: 404 });
    },
  };
  await assert.rejects(libraryCommand(ctx1, ['update']), (e) => {
    assert.equal(e.code, 'INDEX_UNAVAILABLE');
    assert.equal(e.details?.failed?.length, 2, 'records mirror failure and single 404 attempt');
    assert.equal(e.details.failed[0].url, 'https://mirror.invalid/m/indexes/libraries.json');
    assert.match(e.details.failed[0].error, /HTTP 503/);
    assert.match(e.details.failed[1].error, /HTTP 404/);
    return true;
  });
  assert.equal(seenUrls.filter((u) => u === LIB_INDEX_URL).length, 1, 'HTTP 404 must not retry');

  /* 2) 截断/坏 gzip 自动重试后成功（并兼容最小 mock Response.arrayBuffer） */
  const root2 = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-libidx-gz-'));
  t.after(() => fs.rm(root2, { recursive: true, force: true }));
  const good = gzippedLibraryIndex([
    { name: 'Gamma', version: '1.0.0', url: 'https://fixture.invalid/gamma.tar', archiveFileName: 'gamma.tar', checksum: 'SHA-256:00', size: 10, sentence: 'g', architectures: ['*'], dependencies: [] },
  ]);
  let calls = 0;
  const ctx2 = {
    env: { ITERB_HOME: root2, ITERB_MIRROR: 'off', ITERB_RETRY_BASE_MS: '0' },
    cfg: { reuseArduino: false },
    log: {},
    fetch: async () => {
      calls++;
      if (calls === 1) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('not-a-gzip') };
      return { ok: true, status: 200, arrayBuffer: async () => good };
    },
  };
  const res = await libraryCommand(ctx2, ['update']);
  assert.equal(res.libraries, 1);
  assert.equal(calls, 2);
});
