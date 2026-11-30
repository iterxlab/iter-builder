/**
 * [INPUT]: store/libraries、arduino/libraries；本地 tar 夹具、假 fetch，不联网。
 * [OUTPUT]: 多版本并存、精确/空锁、旧布局迁移与恢复、同版本并发安装与独立取消的行为回归。
 * [POS]: 版本化库仓库与项目视图的离线验收。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sha256, writeJsonAtomic } from '../src/core/fsx.mjs';
import { installLibrary, parseLibraryPins, storeLibraries, storeView } from '../src/store/libraries.mjs';
import { createResolver, scanLibraries } from '../src/arduino/libraries.mjs';
import { collectGarbage } from '../src/store/gc.mjs';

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
