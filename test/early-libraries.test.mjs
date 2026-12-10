/**
 * [INPUT]: 依赖 ./fake-platform 的离线假平台（假编译器与假预处理器走同一遍“预处理”，-H 列出打开的头文件，事件记进 ITERB_FAKE_LOG）、
 *          src/build/index.mjs 的 build、src/build/early.mjs 的 samePreprocessing、src/build/discover.mjs 的 preprocCommand/inflightProbes、
 *          src/build/compile.mjs 的 unitCommand、src/build/objcache.mjs 的 DEP_SETTLE_MS/inflightUnits、src/arduino/properties.mjs 的 PropertyMap。
 * [OUTPUT]: 两遍合一遍（build/early 的 createEarlyLibraries）的离线回归：
 *           库源文件在发现期间编译一次、库阶段采纳不重编，目标文件、产物与关掉提前编译的串行流水线逐字节相同，compile_commands 记最终 include 集；
 *           采纳的证明不成立（之后导入的库目录里有与打开过的文件同名的头文件）时库阶段用最终 include 集重编；
 *           编译报的不是缺失头文件（语法错误）时发现照常预处理、库阶段以同样的错误失败；
 *           发现阶段逐文件的 discovery 事件：冷构建全部 probed、compiled = 库源文件数，换构建目录的热构建全部 cached、compiled = 0，最终计数 done = total；
 *           samePreprocessing：GCC 派生的预处理命令对 .cpp 成立，对 .c（发现一律 -x c++）、渲染依赖 build.library_discovery_phase 时不成立；
 *           旧式 1.0 库（无 src/）按 Arduino 规范仅编译根目录与 utility/ 直接子文件，不递归 utility/* 非 Arduino 后端子目录（如 RF24/utility/MRAA）。
 * [POS]: test 的构建流水线测试；对应 ESP32 冷构建里 39 个库源文件先预处理一遍、再编译一遍的双倍头文件查找。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build } from '../src/build/index.mjs';
import { samePreprocessing } from '../src/build/early.mjs';
import { inflightProbes, preprocCommand } from '../src/build/discover.mjs';
import { unitCommand } from '../src/build/compile.mjs';
import { DEP_SETTLE_MS, inflightUnits } from '../src/build/objcache.mjs';
import { PropertyMap } from '../src/arduino/properties.mjs';
import { librarySources, scanLibraries } from '../src/arduino/libraries.mjs';
import { FQBN, fakeContext } from './fake-platform.mjs';

/* sketch → LA（sketch 链）；LA/B.cpp → LB（库源文件发现才导入）。files 覆盖默认的库文件 */
async function world(files = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-onepass-'));
  const events = [];
  const ctx = await fakeContext(root, (e) => events.push(e));
  const sketch = path.join(root, 'app');
  const lib = (...p) => path.join(sketch, 'libraries', ...p);
  const all = {
    'LA/LA.h': '#pragma once\n',
    'LA/A.cpp': '#include <LA.h>\nint a;\n',
    'LA/B.cpp': '#include <LB.h>\nint b;\n',
    'LB/LB.h': '#pragma once\n',
    'LB/LB.cpp': '#include "LB.h"\nint lb;\n',
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    if (text === null) continue;
    await fs.mkdir(path.dirname(lib(rel)), { recursive: true });
    await fs.writeFile(lib(rel), text);
  }
  await fs.writeFile(path.join(sketch, 'app.ino'), '#include <LA.h>\nvoid setup() {}\nvoid loop() {}\n');
  const log = path.join(root, 'events.log');
  process.env.ITERB_FAKE_LOG = log;
  process.env.ITERB_FAKE_GATE = path.join(root, 'gate');
  await fs.writeFile(process.env.ITERB_FAKE_GATE, ''); // 不测时序：慢标记直接放行
  await new Promise((r) => setTimeout(r, DEP_SETTLE_MS + 150));
  const run = (name, extra = {}) => build(ctx, { sketch, fqbn: FQBN, platformVersion: '1.0.0', buildDir: path.join(root, 'builds', name), ...extra });
  const seen = async () => (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => l.slice(0, l.lastIndexOf(' ')));
  const reset = async () => { await fs.rm(log, { force: true }); events.length = 0; };
  const coldCache = () => fs.rm(path.join(root, 'home', 'cache'), { recursive: true, force: true });
  return { root, run, seen, reset, coldCache, events, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

/* 库阶段之前有钩子：提前编译不成立，库照串行流水线在库阶段编译（钩子本身什么都不做） */
const serialHook = `recipe.hooks.libraries.prebuild.1.pattern="${process.execPath.replace(/\\/g, '/')}" -e 0`;
const count = (list, what) => list.filter((e) => e === what).length;
const bytes = (r, rel) => fs.readFile(path.join(r.buildDir, rel));
const finalOf = (events, type) => events.filter((e) => e.type === type).at(-1);
/* 假编译器每次编译另记一行 "includes <名字> <-I 目录数>"：发现期间的提前编译用的是当时较短的 include 集 */
const includeCounts = (list, f) => list.filter((e) => e.startsWith(`includes ${f} `)).map((e) => Number(e.split(' ').pop()));

test('library sources compile during discovery and the library step adopts them: one compile each, same bytes as the serial pipeline', async (t) => {
  const w = await world();
  t.after(w.cleanup);
  const r = await w.run('onepass');
  const seen = await w.seen();
  for (const f of ['A.cpp', 'B.cpp', 'LB.cpp']) assert.equal(count(seen, `compile ${f}`), 1, `${f} compiled exactly once`);
  assert.equal(finalOf(w.events, 'discovery').compiled, 3, 'all three were compiled during discovery');
  assert.deepEqual(includeCounts(seen, 'A.cpp'), [3], 'A.cpp compiled with the include set of its discovery step (core, variant, LA)');
  assert.deepEqual(r.libraries.map((l) => l.name), ['LA', 'LB']);
  assert.deepEqual([r.compiled.libraries, r.compiled.restored.libraries, r.compiled.shared.libraries], [3, 0, 0]);
  const db = JSON.parse(await fs.readFile(path.join(r.buildDir, 'compile_commands.json'), 'utf8'));
  const a = db.find((c) => c.file.endsWith('A.cpp'));
  assert.ok(a.arguments.some((x) => x.startsWith('-I') && x.endsWith('LB')), 'the recorded command uses the final include set');
  assert.notEqual(await fs.readFile(path.join(r.buildDir, 'libraries/LA/A.cpp.o.cmd'), 'utf8'), '');

  /* 串行参照：清空全局缓存，库阶段之前有钩子 */
  await w.reset();
  await w.coldCache();
  const s = await w.run('serial', { properties: [serialHook] });
  const serial = await w.seen();
  for (const f of ['A.cpp', 'B.cpp', 'LB.cpp']) assert.equal(count(serial, `compile ${f}`), 1, f);
  assert.equal(finalOf(w.events, 'discovery').compiled, 0, 'the reference build compiles nothing during discovery');
  assert.deepEqual(includeCounts(serial, 'A.cpp'), [4], 'the reference compiles with the final include set');
  for (const rel of ['libraries/LA/A.cpp.o', 'libraries/LA/B.cpp.o', 'libraries/LB/LB.cpp.o']) assert.deepEqual(await bytes(r, rel), await bytes(s, rel), rel);
  assert.deepEqual(r.artifacts.map((x) => [x.name, x.sha256]), s.artifacts.map((x) => [x.name, x.sha256]));

  /* 无改动重编：发现走本地缓存、库已是最新，不编译 */
  await w.reset();
  const again = await w.run('onepass');
  assert.deepEqual([again.compiled.libraries, again.compiled.restored.libraries], [0, 0]);
  assert.equal((await w.seen()).filter((e) => e.startsWith('compile ')).length, 0);
  assert.equal(inflightProbes(), 0);
  assert.equal(inflightUnits(), 0);
});

test('adoption is refused when a library imported later holds a file named like one the early compile opened: the library step recompiles', async (t) => {
  /* A.cpp 打开的 x.h 在 LA 里；之后导入的 LB 也有 x.h（GCC 仍先找到 LA 的，但证明只看“追加目录里有没有同名文件”，宁可重编） */
  const w = await world({ 'LA/x.h': '#pragma once\n', 'LA/A.cpp': '#include <x.h>\nint a;\n', 'LB/x.h': '#pragma once\n' });
  t.after(w.cleanup);
  const r = await w.run('onepass');
  const seen = await w.seen();
  assert.deepEqual(includeCounts(seen, 'A.cpp'), [3, 4], 'A.cpp compiled early, then again with the final include set');
  assert.deepEqual(includeCounts(seen, 'B.cpp'), [4], 'B.cpp was compiled once LB was imported: adopted');
  await w.reset();
  await w.coldCache();
  const s = await w.run('serial', { properties: [serialHook] });
  assert.deepEqual(await bytes(r, 'libraries/LA/A.cpp.o'), await bytes(s, 'libraries/LA/A.cpp.o'));
  assert.deepEqual(r.artifacts.map((x) => [x.name, x.sha256]), s.artifacts.map((x) => [x.name, x.sha256]));
});

test('a library compile that fails for another reason than a missing header leaves discovery to the preprocessor and fails in the library step', async (t) => {
  const w = await world({ 'LA/A.cpp': '#include <LA.h>\nvoid f() { /* ITERB_BROKEN */ }\n' });
  t.after(w.cleanup);
  const err = await w.run('onepass').then(() => null, (e) => e);
  assert.equal(err?.code, 'COMMAND_FAILED');
  assert.match(err.message, /compile A\.cpp failed/);
  assert.match(err.details.stderr, /has no member named 'setMode'/);
  const phases = w.events.filter((e) => e.type === 'phase').map((e) => e.phase);
  assert.ok(phases.includes('libraries'), 'the error is reported by the library step, as in the serial pipeline');
  await w.coldCache();
  const serialErr = await w.run('serial', { properties: [serialHook] }).then(() => null, (e) => e);
  assert.deepEqual([serialErr?.code, serialErr?.details.stderr], [err.code, err.details.stderr]);
});

test('discovery reports per-file progress: cold builds probe every file and compile the library sources, a warm build answers all from the cache', async (t) => {
  const w = await world();
  t.after(w.cleanup);
  await w.run('cold');
  const cold = w.events.filter((e) => e.type === 'discovery');
  assert.ok(cold.length >= 2, 'more than the final count');
  for (const e of cold) {
    assert.deepEqual([e.scope, e.variant, e.sketch, e.fqbn, e.phase], ['build', 'device', 'app', FQBN, 'discover']);
    assert.equal(e.done, e.cached + e.shared + e.probed);
    assert.ok(e.done <= e.total);
  }
  const last = finalOf(w.events, 'discovery');
  assert.deepEqual([last.done, last.total, last.cached, last.shared, last.probed, last.compiled, last.current], [4, 4, 0, 0, 4, 3, null]);
  const phases = w.events.filter((e) => e.type === 'phase' || e.type === 'discovery').map((e) => e.type === 'phase' ? e.phase : 'discovery');
  assert.ok(phases.indexOf('discovery') > phases.indexOf('discover') && phases.lastIndexOf('discovery') < phases.indexOf('sketch'), 'discovery events sit inside the discover phase');

  /* 另一个构建目录：本地一级缓存没有，全局发现缓存与目标文件缓存都有 */
  await w.reset();
  await w.run('warm');
  const warm = finalOf(w.events, 'discovery');
  assert.deepEqual([warm.done, warm.total, warm.cached, warm.probed, warm.compiled], [4, 4, 4, 0, 0]);
  const lb = w.events.filter((e) => e.type === 'units' && e.phase === 'libraries').at(-1);
  assert.deepEqual([lb.done, lb.restored, lb.shared, lb.compiled, lb.waiting], [3, 3, 0, 0, 0]);
});

test('samePreprocessing: a GCC-derived discovery command matches the C++ compile, not a C compile or a phase-dependent render', () => {
  const props = (extra = []) => new PropertyMap([
    ['build.path', '/b'],
    ['compiler.cpp.flags', '-MMD -c -std=gnu++17 {build.discovery_only}'],
    ['compiler.c.flags', '-MMD -c -std=gnu17'],
    ['build.discovery_only', ''],
    ['recipe.cpp.o.pattern', '"/t/riscv32-esp-elf-g++" {compiler.cpp.flags} -DX=1 -w {includes} "{source_file}" -o "{object_file}"'],
    ['recipe.c.o.pattern', '"/t/riscv32-esp-elf-gcc" {compiler.c.flags} -DX=1 {includes} "{source_file}" -o "{object_file}"'],
    ...extra,
  ]);
  const check = (p, source) => samePreprocessing(unitCommand(p, { source, object: '/b/libraries/L/x.o', includes: ['/l/L'] }), preprocCommand(p, source, ['/l/L']), source);
  assert.equal(check(props(), '/l/L/a.cpp'), true);
  assert.equal(check(props(), '/l/L/a.c'), false, 'discovery preprocesses every source as C++');
  const pre = preprocCommand(props(), '/l/L/a.cpp', ['/l/L']);
  assert.equal(samePreprocessing(unitCommand(props(), { source: '/l/L/a.cpp', object: '/b/x.o', includes: ['/l/L', '/l/M'] }), pre, '/l/L/a.cpp'), false, 'another include set');
  /* 平台按 build.library_discovery_phase 改了渲染：发现命令多出一个宏，不再等价 */
  const phased = props([['build.discovery_only', '{build.library_discovery_phase}'], ['build.library_discovery_phase', '']]);
  const p2 = preprocCommand(phased, '/l/L/a.cpp', ['/l/L']);
  const c2 = unitCommand(phased, { source: '/l/L/a.cpp', object: '/b/x.o', includes: ['/l/L'] });
  assert.equal(samePreprocessing(c2, p2, '/l/L/a.cpp'), false);
});

test('legacy library (no src/) compiles root and direct utility/ files only, ignoring nested utility/* subdirectories (e.g. RF24/utility/MRAA)', async (t) => {
  const w = await world({
    'LA/library.properties': 'name=LA\nversion=1.6.2\narchitectures=*\n',
    'LA/utility/direct_helper.h': '#pragma once\n',
    'LA/utility/direct_helper.cpp': '#include "direct_helper.h"\nint helper_val = 1;\n',
    'LA/utility/MRAA/spi.cpp': '#include <mraa.h>\nvoid f() { /* ITERB_BROKEN */ }\n',
    'LA/utility/SPIDEV/spi.cpp': '#include <linux/spi/spidev.h>\nvoid g() { /* ITERB_BROKEN */ }\n',
    'LB/library.properties': 'name=LB\nversion=1.0.0\narchitectures=*\n',
    'LB/src/LB.h': '#pragma once\n',
    'LB/src/nested/deep.cpp': '#include "LB.h"\nint deep_lb = 2;\n',
    'LB/LB.h': null,
    'LB/LB.cpp': null,
  });
  t.after(w.cleanup);

  const libs = await scanLibraries([{ dir: path.join(w.root, 'app', 'libraries'), priority: 300, location: 'user' }]);
  const la = libs.find((l) => l.name === 'LA');
  const lb = libs.find((l) => l.name === 'LB');
  assert.equal(la.recursive, false, 'LA has no src/ so it uses legacy 1.0 layout');
  assert.equal(lb.recursive, true, 'LB has src/ + library.properties so it uses 1.5 recursive layout');

  const laSrc = await librarySources(la);
  assert.deepEqual(
    laSrc.sources.map((f) => path.relative(la.dir, f).replace(/\\/g, '/')).sort(),
    ['A.cpp', 'B.cpp', 'utility/direct_helper.cpp'],
    'nested utility/MRAA and utility/SPIDEV sources must not be collected',
  );
  assert.deepEqual(
    laSrc.includes.map((d) => path.relative(la.dir, d).replace(/\\/g, '/')),
    ['', 'utility'],
  );

  const lbSrc = await librarySources(lb);
  assert.deepEqual(
    lbSrc.sources.map((f) => path.relative(lb.dir, f).replace(/\\/g, '/')),
    ['src/nested/deep.cpp'],
    '1.5 src/ libraries remain recursive',
  );

  const r = await w.run('legacy-utility-nonrecursive');
  const seen = await w.seen();
  assert.equal(count(seen, 'compile direct_helper.cpp'), 1);
  assert.equal(count(seen, 'compile deep.cpp'), 1);
  assert.equal(count(seen, 'compile spi.cpp'), 0, 'nested non-Arduino utility/*/spi.cpp must never be compiled');
  assert.deepEqual(r.libraries.map((l) => l.name), ['LA', 'LB']);
});
