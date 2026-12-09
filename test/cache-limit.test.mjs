/**
 * [INPUT]: 依赖 store/gc 的 trimCaches/collectGarbage/shouldTrimAfterBuild/USE_GRACE_MS，core/config 的 loadConfig/parseSize/DEFAULT_CACHE_LIMIT，src/context 的 createContext。
 * [OUTPUT]: 全局目标文件 + 依赖发现缓存的容量上限回归：超限时从最久未用的键目录淘汰到不超过上限；宽限期内用过的不淘汰（可暂时超出）；
 *           Windows 上正被打开的条目改名失败、不淘汰；上限来自 ITERB_CACHE_LIMIT / config.json 的 cacheLimit（缺省 2 GiB，0 = 不设，写错报 USAGE）；
 *           同一进程里并行构建的淘汰：正在进行、且在调用方缓存写入结束（writtenBy）之后才开始的那次直接共用，否则（或没给 writtenBy）各自做；
 *           gc 缺省淘汰到上限并收走死进程留下的 .evict-*，gc --all 连 cache/objects 一起清；
 *           缺省位置的构建目录（cache/builds/<键>）与两个缓存合计、按最近使用一起淘汰，宽限期内用过的不动，正被占用的（useBuildDir）多久都不动（淘汰与 gc 都是），
 *           构建持有的 <buildDir>.lock（唯一的锁）使淘汰与 gc 不等待地跳过该目录、锁本身不当构建目录，死进程的锁不算、目录已不在的死锁被 gc 收走，仿真登记占用要等同目录的构建；
 *           进程已不在的占用标记不算并被 gc 收走，别处的构建目录不受管理；临时目录里的 sketch 的构建淘汰旧构建目录、保留自己的；
 *           shouldTrimAfterBuild 计入构建产物字节并响应 cacheLimit 调低/从 0 启用；gc-sizes.json 受 1s 墙钟落定守卫保护、同滴答连续写入不会缓存陈旧体积。
 * [POS]: test 的离线单元测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildDirLock, collectGarbage, shouldTrimAfterBuild, trimCaches, useBuildDir, USE_GRACE_MS } from '../src/store/gc.mjs';
import { build } from '../src/build/index.mjs';
import { DEP_SETTLE_MS } from '../src/build/objcache.mjs';
import { FQBN, fakeContext } from './fake-platform.mjs';
import { DEFAULT_CACHE_LIMIT, loadConfig, parseSize } from '../src/core/config.mjs';
import { createContext } from '../src/context.mjs';

const HOUR = 3600 * 1000;

async function home() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-cachelimit-'));
  const ctx = await createContext({ env: { ITERB_HOME: root, ITERB_REUSE_ARDUINO: '0' }, quiet: true, fetch() { throw new Error('offline'); } });
  return { root, ctx };
}

/* 一个键目录：objects 下 <xx>/<键>/<条目>/object.o，discovery 下 <xx>/<键>/<条目>.json；最近使用 = 键目录修改时间 */
async function keyDir(root, cache, key, bytes, usedAgo) {
  const dir = path.join(root, 'cache', cache, key.slice(0, 2), key);
  if (cache === 'objects') {
    await fs.mkdir(path.join(dir, 'e1'), { recursive: true });
    await fs.writeFile(path.join(dir, 'e1', 'object.o'), Buffer.alloc(bytes));
  } else {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'e1.json'), Buffer.alloc(bytes, 0x20));
  }
  const t = new Date(Date.now() - usedAgo);
  await fs.utimes(dir, t, t);
  return dir;
}

const present = (p) => fs.stat(p).then(() => true, () => false);

/* 一个缺省位置的构建目录：cache/builds/<键>/<文件>；最近使用 = 目录修改时间 */
async function buildKey(root, key, bytes, usedAgo) {
  const dir = path.join(root, 'cache', 'builds', key);
  await fs.mkdir(path.join(dir, 'sketch'), { recursive: true });
  await fs.writeFile(path.join(dir, 'sketch', 'x.ino.o'), Buffer.alloc(bytes));
  const t = new Date(Date.now() - usedAgo);
  await fs.utimes(dir, t, t);
  return dir;
}

test('over the limit, the least recently used key directories go first, objects and discovery together', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const k1 = await keyDir(root, 'objects', 'aa01', 100, 4 * HOUR);
  const k2 = await keyDir(root, 'discovery', 'bb02', 100, 3 * HOUR);
  const k3 = await keyDir(root, 'objects', 'cc03', 100, 2 * HOUR);
  const k4 = await keyDir(root, 'discovery', 'dd04', 100, 1 * HOUR);
  const r = await trimCaches(ctx, { limit: 250 });
  assert.deepEqual(r.removed, [k1, k2]);
  assert.equal(r.freedBytes, 200);
  assert.ok(r.totalBytes <= 250);
  assert.deepEqual(await Promise.all([k1, k2, k3, k4].map(present)), [false, false, true, true]);
  assert.deepEqual((await fs.readdir(path.join(root, 'cache', 'objects', 'aa'))).filter((n) => n.startsWith('.')), [], 'no .evict-* left behind');
});

test('key directories used within the grace period stay even over the limit; under the limit nothing is touched', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const recent = await keyDir(root, 'objects', 'aa01', 100, USE_GRACE_MS / 2);
  const old = await keyDir(root, 'objects', 'bb02', 100, 2 * USE_GRACE_MS);
  const r = await trimCaches(ctx, { limit: 1 });
  assert.deepEqual(r.removed, [old]);
  assert.ok(await present(recent), 'in use by this or another build: not evicted');
  assert.equal(r.totalBytes, 100, 'the total may stay above the limit until it ages');
  assert.deepEqual((await trimCaches(ctx, { limit: 1000 })).removed, []);
  assert.deepEqual((await trimCaches(ctx, { limit: 0 })).removed, [], '0 = no limit');
});

test('an entry that is open right now is not evicted (Windows refuses the rename)', { skip: process.platform !== 'win32' && 'POSIX lets an open file be renamed; readers there are covered by the grace period' }, async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = await keyDir(root, 'objects', 'aa01', 100, 2 * USE_GRACE_MS);
  const handle = await fs.open(path.join(dir, 'e1', 'object.o'), 'r');
  try {
    assert.deepEqual((await trimCaches(ctx, { limit: 1 })).removed, []);
    assert.ok(await present(path.join(dir, 'e1', 'object.o')));
  } finally { await handle.close(); }
  assert.deepEqual((await trimCaches(ctx, { limit: 1 })).removed, [dir], 'closed again: evicted');
});

test('concurrent builds share an eviction pass that started after their cache writes; one that started earlier, or a call without writtenBy, runs its own', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  await keyDir(root, 'objects', 'aa01', 100, 2 * USE_GRACE_MS);
  await keyDir(root, 'discovery', 'bb02', 100, 1 * HOUR);
  const writtenBy = Date.now() - 1;
  const first = trimCaches(ctx, { limit: 1000, writtenBy });
  const joined = trimCaches(ctx, { limit: 1000, writtenBy }); // 它的写入在 first 开始扫描之前就结束了：同一次淘汰
  const later = trimCaches(ctx, { limit: 1000, writtenBy: Date.now() + 1000 }); // 写入在 first 开始之后才结束：自己再扫一次
  const own = trimCaches(ctx, { limit: 1000 }); // gc 命令等没给 writtenBy：自己做
  const other = trimCaches(ctx, { limit: 500, writtenBy }); // 上限不同：不是同一次淘汰
  const [a, b, c, d, e] = await Promise.all([first, joined, later, own, other]);
  assert.equal(b, a, 'the second build got the result of the pass already running');
  for (const r of [c, d, e]) assert.notEqual(r, a);
  for (const r of [a, c, d, e]) assert.deepEqual([r.totalBytes, r.removed], [200, []]);
  /* 结束后不再登记：之后的调用重新扫描 */
  assert.notEqual(await trimCaches(ctx, { limit: 1000, writtenBy }), a);
});

test('the limit comes from ITERB_CACHE_LIMIT or config.json cacheLimit, 2 GiB by default', async (t) => {
  const { root } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal((await loadConfig({ ITERB_HOME: root })).cacheLimit, DEFAULT_CACHE_LIMIT);
  assert.equal(DEFAULT_CACHE_LIMIT, 2 * 1024 ** 3);
  await fs.writeFile(path.join(root, 'config.json'), JSON.stringify({ cacheLimit: '1G' }));
  assert.equal((await loadConfig({ ITERB_HOME: root })).cacheLimit, 1024 ** 3);
  assert.equal((await loadConfig({ ITERB_HOME: root, ITERB_CACHE_LIMIT: '500M' })).cacheLimit, 500 * 1024 ** 2, 'the environment wins');
  assert.equal((await loadConfig({ ITERB_HOME: root, ITERB_CACHE_LIMIT: '0' })).cacheLimit, 0);
  assert.equal(parseSize('123456'), 123456);
  assert.equal(parseSize('1.5GiB'), 1.5 * 1024 ** 3);
  await assert.rejects(loadConfig({ ITERB_HOME: root, ITERB_CACHE_LIMIT: 'lots' }), (e) => e.code === 'USAGE');
});

test('gc trims to the limit and collects .evict-* left by dead processes; gc --all also clears cache/objects', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'config.json'), JSON.stringify({ cacheLimit: 150 }));
  const limited = await createContext({ env: ctx.env, quiet: true, fetch() { throw new Error('offline'); } });
  const old = await keyDir(root, 'objects', 'aa01', 100, 3 * HOUR);
  const newer = await keyDir(root, 'objects', 'bb02', 100, 2 * HOUR);
  const leftover = path.join(root, 'cache', 'objects', 'aa', '.evict-999999-dead');
  await fs.mkdir(leftover, { recursive: true });
  const r = await collectGarbage(limited);
  assert.ok(r.removed.includes(old) && r.removed.includes(leftover) && !r.removed.includes(newer));
  assert.ok(await present(newer));
  await collectGarbage(limited, { all: true });
  assert.ok(!(await present(path.join(root, 'cache', 'objects'))), 'gc --all clears the object cache');
});

test('build directories under cache/builds count toward the limit and go least recently used first, together with the caches', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const b1 = await buildKey(root, '0000000000000001', 100, 4 * HOUR);
  const k2 = await keyDir(root, 'objects', 'bb02', 100, 3 * HOUR);
  const b3 = await buildKey(root, '0000000000000003', 100, 2 * HOUR);
  const k4 = await keyDir(root, 'discovery', 'dd04', 100, 1 * HOUR);
  const r = await trimCaches(ctx, { limit: 250 });
  assert.deepEqual(r.removed, [b1, k2]);
  assert.equal(r.freedBytes, 200);
  assert.deepEqual(await Promise.all([b1, k2, b3, k4].map(present)), [false, false, true, true]);
  assert.deepEqual((await fs.readdir(path.join(root, 'cache', 'builds'))).filter((n) => n.startsWith('.')), [], 'no .evict-* left behind');
  assert.deepEqual((await trimCaches(ctx, { limit: 1 })).removed, [b3, k4], 'over the limit again: the rest go oldest first');
});

test('a build directory used within the grace period stays even over the limit', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const recent = await buildKey(root, '0000000000000001', 100, USE_GRACE_MS / 2);
  const old = await buildKey(root, '0000000000000002', 100, 2 * USE_GRACE_MS);
  const r = await trimCaches(ctx, { limit: 1 });
  assert.deepEqual(r.removed, [old]);
  assert.ok(await present(recent));
  assert.equal(r.totalBytes, 100, 'the total may stay above the limit until it ages');
});

test('a build directory in use is never removed, however old, by eviction or by gc; releasing it marks it used now', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const busy = await buildKey(root, '0000000000000001', 100, 10 * HOUR);
  const idle = await buildKey(root, '0000000000000002', 100, 9 * HOUR);
  const release = await useBuildDir(ctx.env, busy);
  /* 占用时 touch 过；改回很久以前：只有占用标记能挡住淘汰（now 推后也一样） */
  const long = new Date(Date.now() - 10 * HOUR);
  await fs.utimes(busy, long, long);
  const r = await trimCaches(ctx, { limit: 1, now: Date.now() + 100 * HOUR });
  assert.deepEqual(r.removed, [idle]);
  assert.ok(await present(path.join(busy, 'sketch', 'x.ino.o')));
  const gc = await collectGarbage(ctx);
  assert.ok(!gc.removed.includes(busy), 'gc does not remove a build directory in use');
  assert.ok(await present(path.join(busy, 'sketch', 'x.ino.o')));
  await release();
  assert.ok(Date.now() - (await fs.stat(busy)).mtimeMs < USE_GRACE_MS, 'released: last use is now');
  assert.deepEqual((await trimCaches(ctx, { limit: 1 })).removed, [], 'just released: inside the grace period');
  assert.deepEqual((await trimCaches(ctx, { limit: 1, now: Date.now() + 2 * USE_GRACE_MS })).removed, [busy], 'released and aged: evicted');
  assert.deepEqual((await fs.readdir(path.join(root, 'cache', 'builds'))).filter((n) => n.startsWith('.')), [], 'no marker or .evict-* left');
});

test('two holders of one build directory: it stays until both release; a marker left by a dead process does not protect it and gc collects it', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = await buildKey(root, '0000000000000001', 100, 10 * HOUR);
  const later = Date.now() + 100 * HOUR;
  const a = await useBuildDir(ctx.env, dir); const b = await useBuildDir(ctx.env, dir);
  await a();
  assert.deepEqual((await trimCaches(ctx, { limit: 1, now: later })).removed, [], 'still held by the other');
  await b();
  const dead = path.join(root, 'cache', 'builds', '.use-0000000000000001-999999-deadbeef');
  await fs.writeFile(dead, '');
  assert.deepEqual((await trimCaches(ctx, { limit: 1, now: later })).removed, [dir], 'the dead holder does not count');
  assert.ok((await collectGarbage(ctx)).removed.includes(dead), 'gc collects the dead marker');
  assert.ok(!(await present(dead)));
});

/* 构建持有的锁：<buildDir>.lock 里记持有者（core/fsx withLock 的 owner.json） */
async function lockedBy(dir, pid) {
  await fs.mkdir(buildDirLock(dir), { recursive: true });
  await fs.writeFile(path.join(buildDirLock(dir), 'owner.json'), JSON.stringify({ pid, host: os.hostname(), id: 'test' }));
}

test('a build directory whose build lock is held (a build is running) is skipped by eviction and gc without waiting; the lock itself is not a build directory', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const building = await buildKey(root, '0000000000000001', 100, 10 * HOUR);
  const idle = await buildKey(root, '0000000000000002', 100, 9 * HOUR);
  await lockedBy(building, process.pid); // 持有者活着：同一进程里的构建，或别的进程
  const started = Date.now();
  const r = await trimCaches(ctx, { limit: 1, now: Date.now() + 100 * HOUR });
  assert.deepEqual(r.removed, [idle], 'the locked directory and its lock are not evicted');
  assert.ok(Date.now() - started < 5000, 'eviction does not wait for the build');
  assert.ok(!(await collectGarbage(ctx)).removed.some((p) => p.startsWith(building)), 'gc leaves the building directory and its lock alone');
  assert.ok(await present(path.join(building, 'sketch', 'x.ino.o')));
  assert.ok(await present(buildDirLock(building)));
  /* 构建结束（锁释放）：照常按最近使用淘汰 */
  await fs.rm(buildDirLock(building), { recursive: true });
  assert.deepEqual((await trimCaches(ctx, { limit: 1, now: Date.now() + 100 * HOUR })).removed, [building]);
});

test('a build lock left by a process that is gone does not protect the directory; gc collects a lock whose directory is gone', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = await buildKey(root, '0000000000000001', 100, 10 * HOUR);
  await lockedBy(dir, 999999);
  assert.deepEqual((await trimCaches(ctx, { limit: 1 })).removed, [dir], 'the dead holder is reclaimed and the directory evicted');
  assert.ok(!(await present(buildDirLock(dir))), 'the reclaimed lock is released');
  const gone = path.join(root, 'cache', 'builds', '0000000000000009');
  await lockedBy(gone, 999999);
  const live = path.join(root, 'cache', 'builds', '000000000000000a');
  await lockedBy(live, process.pid);
  const r = await collectGarbage(ctx);
  assert.ok(r.removed.includes(buildDirLock(gone)), 'a dead lock with no directory is collected');
  assert.ok(await present(buildDirLock(live)), 'a live lock is kept even before its directory exists (first build)');
});

test('a simulation run registers its use under the build lock: it waits for a running build of the same directory', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = await buildKey(root, '0000000000000001', 100, 0);
  await lockedBy(dir, process.pid);
  let registered = false;
  const use = useBuildDir(ctx.env, dir).then((release) => { registered = true; return release; });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(registered, false, 'waiting while the build holds the lock');
  await fs.rm(buildDirLock(dir), { recursive: true });
  const release = await use;
  assert.equal((await fs.readdir(path.join(root, 'cache', 'builds'))).filter((n) => n.startsWith('.use-0000000000000001-')).length, 1);
  await release();
});

test('gc, with or without --all, collects build-directory evictions left by a process that is gone', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const all of [false, true]) {
    const leftover = path.join(root, 'cache', 'builds', '.evict-999999-dead');
    await fs.mkdir(leftover, { recursive: true });
    assert.ok((await collectGarbage(ctx, { all })).removed.includes(leftover), `all: ${all}`);
    assert.ok(!(await present(leftover)));
  }
});

test('gc removes every build directory not in use, regardless of age; one outside cache/builds is not managed', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fresh = await buildKey(root, '0000000000000001', 100, 0);
  const busy = await buildKey(root, '0000000000000002', 100, 0);
  const elsewhere = path.join(root, 'my-build');
  await fs.mkdir(elsewhere);
  const release = await useBuildDir(ctx.env, busy); t.after(release);
  const outside = await useBuildDir(ctx.env, elsewhere); await outside();
  assert.equal((await fs.readdir(path.join(root, 'cache', 'builds'))).filter((n) => n.startsWith('.use-0000000000000002-')).length, 1);
  assert.deepEqual((await fs.readdir(path.join(root, 'cache', 'builds'))).filter((n) => n.includes('my-build')), [], 'no marker for a directory elsewhere');
  const r = await collectGarbage(ctx);
  assert.ok(r.removed.includes(fresh) && !r.removed.includes(busy));
  assert.deepEqual(await Promise.all([fresh, busy, elsewhere].map(present)), [false, true, true]);
});

test('a build of a sketch in a new temporary directory evicts old build directories and keeps its own', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-cachelimit-build-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ctx = await fakeContext(root);
  const sketchAt = async (name) => {
    const dir = path.join(root, name, 'x');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'x.ino'), 'void setup() {}\nvoid loop() {}\n');
    return dir;
  };
  const first = await sketchAt('run1'); const second = await sketchAt('run2');
  await new Promise((r) => setTimeout(r, DEP_SETTLE_MS + 150));
  const run = (sketch) => build(ctx, { sketch, fqbn: FQBN, platformVersion: '1.0.0' });
  const a = await run(first);
  assert.equal(path.dirname(a.buildDir), path.join(root, 'home', 'cache', 'builds'), 'default location');
  const old = new Date(Date.now() - 3 * HOUR);
  await fs.utimes(a.buildDir, old, old);
  /* 同一份源码换一个临时目录（测试每次都这样）：新的构建目录键，旧的此前只有 gc 才收 */
  ctx.cfg.cacheLimit = 1;
  const b = await run(second);
  assert.notEqual(b.buildDir, a.buildDir, 'another sketch path, another build directory');
  assert.ok(!(await present(a.buildDir)), 'the old build directory was evicted');
  assert.ok(b.artifacts.length > 0);
  for (const f of b.artifacts) assert.ok(await present(f.path), `${f.name} of the build that ran the eviction is kept`);
  assert.deepEqual((await fs.readdir(path.join(root, 'home', 'cache', 'builds'))).filter((n) => n.startsWith('.')), [], 'released: no marker left');
});

test('gc-sizes index enforces wall-clock settle window and never caches same-tick growth', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const keyDir = path.join(root, 'cache', 'objects', 'aa', '0123456789abcdef0123456789abcdef');
  const e1 = '11111111111111111111111111111111';
  const e2 = '22222222222222222222222222222222';
  await fs.mkdir(path.join(keyDir, e1), { recursive: true });
  await fs.writeFile(path.join(keyDir, e1, 'object.o'), Buffer.alloc(4096));
  const st1 = await fs.stat(keyDir);
  /* 即使传入未来合成 now，墙钟未满 1s 的目录不得写入 gc-sizes.json */
  const r1 = await trimCaches(ctx, { limit: 10 ** 9, now: Date.now() + 100 * HOUR });
  assert.equal(r1.totalBytes, 4096);
  const idxRaw = await fs.readFile(path.join(root, 'cache', 'gc-sizes.json'), 'utf8').catch(() => null);
  const idxData = idxRaw ? JSON.parse(idxRaw) : { entries: {} };
  assert.equal(idxData.entries['objects/aa/0123456789abcdef0123456789abcdef'], undefined, 'unsettled key dir is not indexed');

  /* 同滴答再写入第二个 32-hex 条目并强行还原 mtime：二次扫描必须看到最新合计体积 */
  await fs.mkdir(path.join(keyDir, e2), { recursive: true });
  await fs.writeFile(path.join(keyDir, e2, 'object.o'), Buffer.alloc(8192));
  await fs.utimes(keyDir, st1.atime, st1.mtime);
  const r2 = await trimCaches(ctx, { limit: 10 ** 9, now: Date.now() + 100 * HOUR });
  assert.equal(r2.totalBytes, 4096 + 8192);
});

test('shouldTrimAfterBuild accounts for build artifact bytes and reacts immediately when cacheLimit shrinks or activates', async (t) => {
  const { root, ctx } = await home(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const MiB = 1024 * 1024;
  await trimCaches(ctx, { limit: 100 * MiB });
  ctx.cfg.cacheLimit = 100 * MiB;
  assert.equal(shouldTrimAfterBuild(ctx, 1, 10 * MiB), false, 'small build well under 85% budget skips scan');
  assert.equal(shouldTrimAfterBuild(ctx, 1, 80 * MiB), true, 'large artifact bytes push cumulative delta over 85% even for 1 unit');

  await trimCaches(ctx, { limit: 100 * MiB });
  ctx.cfg.cacheLimit = 50 * MiB;
  assert.equal(shouldTrimAfterBuild(ctx, 1, 0), true, 'shrinking cacheLimit mid-process forces immediate trim');

  await trimCaches(ctx, { limit: 0 });
  ctx.cfg.cacheLimit = 0;
  assert.equal(shouldTrimAfterBuild(ctx, 1, 0), false, 'limit=0 skips trim');
  ctx.cfg.cacheLimit = 100 * MiB;
  assert.equal(shouldTrimAfterBuild(ctx, 1, 0), true, 'enabling cacheLimit after limit=0 forces immediate trim');
});
