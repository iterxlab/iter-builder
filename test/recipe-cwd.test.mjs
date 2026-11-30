/**
 * [INPUT]: 依赖 ./fake-platform 的离线假平台（ITERB_FAKE_COMPDIR：假编译器像 GCC -g 一样把 cwd 写进目标文件）、src/build/index.mjs 的 build、
 *          src/build/recipe.mjs 的 recipeCwd、src/build/objcache.mjs 的 DEP_SETTLE_MS、src/core/config.mjs 的 dirs。
 * [OUTPUT]: 配方固定工作目录的离线回归：从另一个目录（另一个工作树）启动、构建另一份同内容的 sketch，库单元全部从全局目标文件缓存复制、core 缓存命中；
 *           目标文件里嵌的是固定工作目录而不是调用方的 cwd；改了库源文件照样重编；相对写法的 --library 按调用方 cwd 解析。
 * [POS]: test 的构建流水线测试；对应工作树 A 编过的库在工作树 B 里因 DW_AT_comp_dir 不同而全部重编。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build } from '../src/build/index.mjs';
import { recipeCwd } from '../src/build/recipe.mjs';
import { DEP_SETTLE_MS } from '../src/build/objcache.mjs';
import { dirs } from '../src/core/config.mjs';
import { FQBN, fakeContext } from './fake-platform.mjs';

async function world() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-cwd-')));
  const ctx = await fakeContext(root);
  const write = async (file, text) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); };
  const libs = path.join(root, 'shared-libs');
  await write(path.join(libs, 'LA', 'LA.h'), '#pragma once\n');
  await write(path.join(libs, 'LA', 'A.cpp'), '#include <LA.h>\nint a;\n');
  /* 两个“工作树”，各有一份内容相同的 sketch */
  for (const tree of ['wtA', 'wtB']) await write(path.join(root, tree, 'app', 'app.ino'), '#include <LA.h>\nvoid setup() {}\nvoid loop() {}\n');
  await new Promise((r) => setTimeout(r, DEP_SETTLE_MS + 150)); // 依赖写完超过 DEP_SETTLE_MS 才入缓存
  const home = process.cwd();
  const from = async (tree, req) => {
    process.chdir(path.join(root, tree));
    try { return await build(ctx, { fqbn: FQBN, platformVersion: '1.0.0', ...req }); } finally { process.chdir(home); }
  };
  return { root, ctx, libs, from, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test('another caller cwd and another copy of the sketch reuse every library object and the core', async (t) => {
  process.env.ITERB_FAKE_COMPDIR = '1';
  const w = await world();
  t.after(async () => { delete process.env.ITERB_FAKE_COMPDIR; await w.cleanup(); });
  const a = await w.from('wtA', { sketch: path.join(w.root, 'wtA', 'app'), libraries: [w.libs] });
  assert.deepEqual([a.compiled.libraries, a.compiled.restored.libraries], [1, 0]);
  const b = await w.from('wtB', { sketch: path.join(w.root, 'wtB', 'app'), libraries: [w.libs] });
  assert.notEqual(b.buildDir, a.buildDir, 'the build directory follows the sketch location');
  assert.deepEqual([b.compiled.libraries, b.compiled.restored.libraries], [0, 1], 'the library unit comes from the global object cache');
  assert.equal(b.compiled.coreCacheHit, true);
  /* 目标文件里嵌的工作目录是固定的那个，与调用方从哪里启动无关 */
  const object = await fs.readFile(path.join(b.buildDir, 'libraries', 'LA', 'A.cpp.o'), 'utf8');
  assert.match(object, new RegExp(`COMPDIR ${(await recipeCwd(dirs(w.ctx.env).cache)).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\r?\\n`));
  assert.doesNotMatch(object, /wtA|wtB/);
  /* 内容变了照样重编 */
  await fs.writeFile(path.join(w.libs, 'LA', 'A.cpp'), '#include <LA.h>\nint a = 2;\n');
  const c = await w.from('wtA', { sketch: path.join(w.root, 'wtA', 'app'), libraries: [w.libs] });
  assert.deepEqual([c.compiled.libraries, c.compiled.restored.libraries], [1, 0], 'a changed library source is recompiled');
});

test('a relative --library directory is resolved against the caller cwd', async (t) => {
  const w = await world();
  t.after(w.cleanup);
  const home = process.cwd();
  process.chdir(w.root);
  const r = await build(w.ctx, { sketch: path.join(w.root, 'wtA', 'app'), fqbn: FQBN, platformVersion: '1.0.0', libraries: ['shared-libs'] })
    .finally(() => process.chdir(home));
  assert.deepEqual(r.libraries.map((l) => [l.name, l.dir]), [['LA', path.join(w.libs, 'LA')]]);
});
