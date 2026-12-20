/**
 * [INPUT]: 依赖 build/core 的 cacheKey，临时目录里的假 sketch 与假 core 命令。
 * [OUTPUT]: core 缓存键的回归：sketch 目录换位置、换写法（绝对 / 相对构建目录）不影响键；sketch 头文件内容变了键必变；以 sketch 路径为前缀的其他路径不被误换；
 *           以构建目录为前缀的其他路径（构建目录 /b 与 /builder-tmp、/bin-tools）也不被误换。
 * [POS]: test 的离线单元测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cacheKey } from '../src/build/core.mjs';

async function sketch(name, header = '#define X 1\n') {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-corekey-')), name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${name}.ino`), 'void setup(){}\nvoid loop(){}\n');
  await fs.writeFile(path.join(dir, 'config.h'), header);
  return dir;
}
const cmd = (buildDir, inc) => [{ line: `"g++" -c "-I${inc}" "-I/sdk/include" "/core/Esp.cpp" -o "${buildDir}/core/Esp.cpp.o"` }];

test('a different sketch directory with the same headers keeps the core key', async () => {
  const a = await sketch('main'); const b = await sketch('main');
  const ka = await cacheKey(cmd('/b1', a), '/b1', { sketchForms: [a], sketchDir: a });
  const kb = await cacheKey(cmd('/b2', b), '/b2', { sketchForms: [b], sketchDir: b });
  assert.equal(ka, kb);
});

test('relative sketch paths at different build-directory depths keep the core key', async () => {
  const a = await sketch('main');
  const k1 = await cacheKey(cmd('/p/b', '..\sketch\main'), '/p/b', { sketchForms: [a, '..\sketch\main'], sketchDir: a });
  const k2 = await cacheKey(cmd('/p/b/x', '..\..\sketch\main'), '/p/b/x', { sketchForms: [a, '..\..\sketch\main'], sketchDir: a });
  assert.equal(k1, k2);
});

test('changing a header in the sketch directory changes the core key', async () => {
  const a = await sketch('main'); const b = await sketch('main', '#define X 2\n');
  const ka = await cacheKey(cmd('/b', a), '/b', { sketchForms: [a], sketchDir: a });
  const kb = await cacheKey(cmd('/b', b), '/b', { sketchForms: [b], sketchDir: b });
  assert.notEqual(ka, kb);
});

test('a path that only starts with the sketch path is not replaced', async () => {
  const a = await sketch('main');
  const other = (inc) => [{ line: `"g++" -c "-I${inc}" "-I${a}2/lib" -o "/b/x.o"` }];
  const b = await sketch('main');
  const ka = await cacheKey(other(a), '/b', { sketchForms: [a], sketchDir: a });
  const kb = await cacheKey([{ line: `"g++" -c "-I${b}" "-I${b}2/lib" -o "/b/x.o"` }], '/b', { sketchForms: [b], sketchDir: b });
  assert.notEqual(ka, kb, 'the sibling directory keeps its real path in the key');
});

/* 构建目录只按完整路径记号替换：TMPDIR 下的 sketch 路径（/var/tmp/x/builder-tmp/...）或工具路径以构建目录 /b 为字符前缀时不能被换成 <BUILD>uilder-tmp，
 * 否则同一 core 换个构建目录就得到另一个键（A100 上 TMPDIR=.../builder-tmp 时下一条用例因此失败） */
test('a path that merely starts with the build directory string keeps its real path in the key', async () => {
  const a = await sketch('main');
  const line = (buildDir) => [{ line: `"g++" -c "-I${a}" "-I/builder-tmp/include" "-I/bin-tools/include" "-ffile-prefix-map=${buildDir}=." "/core/Esp.cpp" -o "${buildDir}/core/Esp.cpp.o"` }];
  const opts = { sketchForms: [a], sketchDir: a };
  assert.equal(await cacheKey(line('/b'), '/b', opts), await cacheKey(line('/b2'), '/b2', opts), 'only the build directory itself becomes the placeholder');
  const other = [{ line: `"g++" -c "-I${a}" "-I/builder-tmp2/include" "-I/bin-tools/include" "-ffile-prefix-map=/b=." "/core/Esp.cpp" -o "/b/core/Esp.cpp.o"` }];
  assert.notEqual(await cacheKey(line('/b'), '/b', opts), await cacheKey(other, '/b', opts), 'a different neighbouring path is a different key');
});

/* GCC -g 把编译时的 cwd 写进每个 core 目标文件（DW_AT_comp_dir）：cwd 不同的 core.a 不是同一份产物 */
test('the compile working directory is part of the core key; the build directory as cwd is a placeholder', async () => {
  const a = await sketch('main');
  const at = (buildDir, cwd) => cmd(buildDir, a).map((c) => ({ ...c, cwd }));
  const opts = { sketchForms: [a], sketchDir: a };
  const k1 = await cacheKey(at('/b', '/work/one'), '/b', opts);
  assert.equal(k1, await cacheKey(at('/b2', '/work/one'), '/b2', opts), 'same cwd, another build directory');
  assert.notEqual(k1, await cacheKey(at('/b', '/work/two'), '/b', opts), 'another cwd is another core');
  assert.equal(await cacheKey(at('/b1', '/b1'), '/b1', opts), await cacheKey(at('/b2', '/b2'), '/b2', opts), 'cwd = build directory in both');
});
