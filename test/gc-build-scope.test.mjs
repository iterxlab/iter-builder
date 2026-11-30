/**
 * [INPUT]: 依赖 store/gc 的 collectGarbage/buildDirLock/useBuildDir、src/api 的 gc、core/fsx 的 touch、src/context 的 createContext 与离线临时 ITERB_HOME。
 * [OUTPUT]: gc({scope: 'build'})（iterb gc --build）的回归：不看容量上限与最近使用，清掉全部未占用的构建目录与 cache/objects、cache/discovery 键目录；
 *           构建持有 <键>.lock 的目录（构建中）与仿真占用中的目录不动且不等待；键目录在扫描之后被用到（touch）时还原不删；
 *           downloads/（含正在下载的 .part 与锁）、packages/、libraries/、cache/core 与被取代的工具一律不碰；与 all 同给或未知 scope 报 USAGE；
 *           经 api.gc 走同一路径（宿主的“清理编译缓存”）。
 * [POS]: test 的离线单元测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildDirLock, collectGarbage, useBuildDir } from '../src/store/gc.mjs';
import { gc } from '../src/api.mjs';
import { createContext } from '../src/context.mjs';

const HOUR = 3600 * 1000;
const present = (p) => fs.stat(p).then(() => true, () => false);

async function home(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-gc-build-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  /* 上限远大于缓存：证明 scope 'build' 不是“淘汰到上限” */
  const env = { ITERB_HOME: root, ITERB_REUSE_ARDUINO: '0', ITERB_CACHE_LIMIT: '100G' };
  const ctx = await createContext({ env, quiet: true, fetch() { throw new Error('offline'); } });
  return { root, ctx };
}

async function file(p, bytes = 10) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, Buffer.alloc(bytes));
  return p;
}

async function aged(dir, ago) {
  const t = new Date(Date.now() - ago);
  await fs.utimes(dir, t, t);
  return dir;
}

/* 一份典型的 ITERB_HOME：编译缓存三类 + 不该碰的 core、下载（含正在下载的 .part 与锁）、平台、工具、库 */
async function seed(root) {
  const c = (...p) => path.join(root, 'cache', ...p);
  const build = c('builds', '0000000000000001');
  const recentBuild = c('builds', '0000000000000002');
  const object = c('objects', 'aa', 'aa01');
  const recentObject = c('objects', 'bb', 'bb02');
  const discovery = c('discovery', 'cc', 'cc03');
  await file(path.join(build, 'sketch', 'x.ino.o'), 100);
  await file(path.join(recentBuild, 'sketch', 'x.ino.o'), 100);
  await file(path.join(object, 'e1', 'object.o'), 100);
  await file(path.join(recentObject, 'e1', 'object.o'), 100);
  await file(path.join(discovery, 'e1.json'), 100);
  await aged(build, 5 * HOUR); await aged(object, 5 * HOUR); await aged(discovery, 5 * HOUR);
  /* 刚用过（宽限期内）：scope 'build' 不看最近使用，照样清 */
  await aged(recentBuild, 0); await aged(recentObject, 0);
  const downloadLock = path.join(root, 'downloads', 'esp32-3.3.0.zip.lock');
  await fs.mkdir(downloadLock, { recursive: true });
  const keep = [
    await file(c('core', 'k1', 'core.a')),
    await file(path.join(root, 'downloads', 'avr-1.8.8.tar.bz2')),
    await file(path.join(root, 'downloads', 'esp32-3.3.0.zip.part')),
    downloadLock,
    await file(path.join(root, 'packages', 'arduino', 'hardware', 'avr', '1.8.8', 'platform.txt')),
    await file(path.join(root, 'packages', 'arduino', 'tools', 'avr-gcc', 'old-version', 'bin', 'gcc')),
    await file(path.join(root, 'libraries', 'Servo', '1.2.2', 'library.properties')),
  ];
  return { build, recentBuild, object, recentObject, discovery, keep };
}

test('gc scope build clears every unused build directory and object/discovery key, ignoring the cap and recency, and nothing else', async (t) => {
  const { root, ctx } = await home(t);
  const s = await seed(root);
  const r = await collectGarbage(ctx, { scope: 'build' });
  for (const p of [s.build, s.recentBuild, s.object, s.recentObject, s.discovery]) {
    assert.ok(r.removed.includes(p), `removed ${p}`);
    assert.ok(!(await present(p)), `gone ${p}`);
  }
  assert.equal(r.freedBytes, 500);
  for (const p of s.keep) assert.ok(await present(p), `kept ${p}`);
  assert.ok(!r.removed.some((p) => !p.startsWith(path.join(root, 'cache'))), 'only cache/ is touched');
  assert.ok(!r.removed.some((p) => p.startsWith(path.join(root, 'cache', 'core'))), 'cache/core is not touched');
  for (const c of ['builds', 'objects/aa', 'discovery/cc']) {
    assert.deepEqual((await fs.readdir(path.join(root, 'cache', c))).filter((n) => n.startsWith('.evict-')), [], `no .evict-* left in ${c}`);
  }
});

test('gc scope build skips, without waiting, a directory a running build holds and one a simulation is reading', async (t) => {
  const { root, ctx } = await home(t);
  const s = await seed(root);
  const building = s.build;
  await fs.mkdir(buildDirLock(building), { recursive: true });
  await fs.writeFile(path.join(buildDirLock(building), 'owner.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), id: 'test' }));
  const release = await useBuildDir(ctx.env, s.recentBuild);
  const started = Date.now();
  const r = await collectGarbage(ctx, { scope: 'build' });
  assert.ok(Date.now() - started < 5000, 'does not wait for the build');
  assert.ok(await present(path.join(building, 'sketch', 'x.ino.o')), 'the building directory stays');
  assert.ok(await present(buildDirLock(building)), 'its lock stays');
  assert.ok(await present(path.join(s.recentBuild, 'sketch', 'x.ino.o')), 'the directory in use stays');
  assert.ok(!r.removed.includes(building) && !r.removed.includes(s.recentBuild));
  assert.ok(!(await present(s.object)), 'the rest is still cleared');
  await release();
  await fs.rm(buildDirLock(building), { recursive: true });
  const again = await collectGarbage(ctx, { scope: 'build' });
  assert.ok(again.removed.includes(building) && again.removed.includes(s.recentBuild), 'cleared once the build and the run are over');
});

test('gc scope build restores a key directory used between the scan and the eviction', async (t) => {
  const { root, ctx } = await home(t);
  const s = await seed(root);
  /* 一个读者在淘汰扫描之后、改名之前 touch：改名后核对修改时间不同 → 改回去。用 rename 的时机模拟：先扫描，再 touch，再淘汰 */
  const fsRename = fs.rename;
  let touched = false;
  fs.rename = async (from, to) => {
    if (!touched && from === s.recentObject) { touched = true; const now = new Date(Date.now() + 5000); await fs.utimes(from, now, now); }
    return fsRename(from, to);
  };
  t.after(() => { fs.rename = fsRename; });
  const r = await collectGarbage(ctx, { scope: 'build' });
  assert.ok(touched);
  assert.ok(!r.removed.includes(s.recentObject), 'a key used during the eviction is restored, not removed');
  assert.ok(await present(path.join(s.recentObject, 'e1', 'object.o')));
  assert.ok(r.removed.includes(s.object));
});

test('gc scope build rejects all and unknown scopes, and api.gc takes the same path', async (t) => {
  const { root, ctx } = await home(t);
  await assert.rejects(collectGarbage(ctx, { scope: 'build', all: true }), (e) => e.code === 'USAGE');
  await assert.rejects(collectGarbage(ctx, { scope: 'everything' }), (e) => e.code === 'USAGE');
  const s = await seed(root);
  const r = await gc(ctx, { scope: 'build' });
  assert.ok(r.removed.includes(s.object));
  for (const p of s.keep) assert.ok(await present(p), `kept ${p}`);
});
