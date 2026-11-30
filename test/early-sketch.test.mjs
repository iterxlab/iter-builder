/**
 * [INPUT]: 依赖 ./fake-platform 的离线假平台（假工具按源文件里的标记放慢预处理、挂起或让编译失败，并把事件与 pid 记进 ITERB_FAKE_LOG）、
 *          src/build/index.mjs 的 build、src/build/discover.mjs 的 inflightProbes、src/build/objcache.mjs 的 DEP_SETTLE_MS/inflightUnits/commandKeyer。
 * [OUTPUT]: sketch 提前编译（build/early）的离线回归：sketch 的编译错误在一个很慢的库源文件发现结束前报出（按事件顺序断言）、慢的预处理器被结束；
 *           正常工程的 sketch 在发现期间编好、sketch 阶段采纳不重编，目标文件与产物和关掉提前编译的串行流水线逐字节相同，记下的命令是最终 include 集；
 *           后来的库可能改变结果（__has_include）时不提前报错，照串行顺序以最终 include 集的编译结果失败；宿主取消时提前编译与发现的子进程都结束、没有残留登记；
 *           同一进程里并行的设备版与仿真版构建同一份暂存 sketch：提前编译只编一份（另一个等它、复制，结局 shared，目标文件与产物相同），发现一结束两边就进入 sketch 阶段（提前编译还在跑）；
 *           追加目录不变式：追加目录里有与打开过的文件同名（路径后缀）的头文件即不成立；hasIncludeQueries 的字面操作数、续行拼接、宏算出的操作数返回 null。
 * [POS]: test 的构建流水线时序测试；时钟工程（WiFiManager 等）的 API 写错时，错误不再等 90 多秒的冷依赖发现。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build } from '../src/build/index.mjs';
import { inflightProbes } from '../src/build/discover.mjs';
import { commandKeyer, DEP_SETTLE_MS, inflightUnits } from '../src/build/objcache.mjs';
import { hasIncludeQueries } from '../src/build/directives.mjs';
import { FQBN, fakeContext } from './fake-platform.mjs';

/* sketch → Sensor（sketch 链）；Sensor.cpp → Net（库源文件发现才导入，预处理很慢） */
async function world(sketchBody, { sensorSource = '#include <Net.h>\n// ITERB_SLOW_PREPROCESS\nint sensor;\n', onEvent } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-early-'));
  const ctx = await fakeContext(root, onEvent);
  const sketch = path.join(root, 'clock');
  const lib = (name) => path.join(sketch, 'libraries', name);
  for (const n of ['Sensor', 'Net']) await fs.mkdir(lib(n), { recursive: true });
  await fs.writeFile(path.join(sketch, 'clock.ino'), `#include <Sensor.h>\n${sketchBody}\nvoid setup() {}\nvoid loop() {}\n`);
  await fs.writeFile(path.join(lib('Sensor'), 'Sensor.h'), '#pragma once\n');
  await fs.writeFile(path.join(lib('Sensor'), 'Sensor.cpp'), sensorSource);
  await fs.writeFile(path.join(lib('Net'), 'Net.h'), '#pragma once\n');
  await fs.writeFile(path.join(lib('Net'), 'Net.cpp'), '#include "Net.h"\nint net;\n');
  const log = path.join(root, 'events.log');
  const gate = path.join(root, 'gate');
  process.env.ITERB_FAKE_LOG = log;
  process.env.ITERB_FAKE_GATE = gate;
  await new Promise((r) => setTimeout(r, DEP_SETTLE_MS + 150));
  const run = (name, extra = {}) => build(ctx, { sketch, fqbn: FQBN, platformVersion: '1.0.0', buildDir: path.join(root, 'builds', name), ...extra });
  const events = async () => (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => {
    const at = l.lastIndexOf(' ');
    return { what: l.slice(0, at), pid: Number(l.slice(at + 1)) };
  });
  return { root, run, events, gate, log, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const index = (list, what) => list.findIndex((e) => e.what === what);

test('a sketch compile error is reported before a slow library discovery finishes, and the slow preprocessor is stopped', async (t) => {
  const w = await world('void broken() { /* ITERB_BROKEN */ }');
  t.after(w.cleanup);
  const err = await w.run('a').then(() => null, (e) => e);
  const seen = await w.events();
  assert.ok(err, 'the build fails');
  assert.equal(err.code, 'COMMAND_FAILED');
  assert.match(err.message, /compile clock\.ino\.cpp failed/);
  assert.match(err.details.stderr, /has no member named 'setMode'/);
  assert.ok(index(seen, 'compile-fail') >= 0, 'the sketch was compiled');
  assert.equal(index(seen, 'slow-end'), -1, 'the error came before the slow library discovery finished');
  for (const e of seen) assert.equal(alive(e.pid), false, `${e.what} (pid ${e.pid}) has exited`);
  assert.equal(inflightProbes(), 0);
  assert.equal(inflightUnits(), 0);
});

test('a sketch compiled during discovery is adopted by the sketch step: same bytes as the serial pipeline, compiled once, final include set recorded', async (t) => {
  const w = await world('int ok;');
  t.after(w.cleanup);
  const r = await w.run('early');
  const seen = await w.events();
  const sketchCompiles = seen.filter((e) => e.what === 'compile clock.ino.cpp');
  assert.equal(sketchCompiles.length, 1, 'compiled once, not again in the sketch step');
  assert.ok(seen.indexOf(sketchCompiles[0]) < index(seen, 'slow-end'), 'the sketch was compiled while the slow library discovery was running');
  assert.deepEqual([r.compiled.sketch, r.compiled.restored.sketch], [1, 0]);
  assert.deepEqual(r.libraries.map((l) => l.name), ['Sensor', 'Net']);
  const db = JSON.parse(await fs.readFile(path.join(r.buildDir, 'compile_commands.json'), 'utf8'));
  const entry = db.find((c) => c.file.endsWith('clock.ino.cpp'));
  assert.ok(entry.arguments.some((a) => a.startsWith('-I') && a.endsWith('Net')), 'the recorded command uses the final include set');

  /* 串行参照：平台有 sketch.prebuild 钩子时不提前编译（钩子本身不产出任何东西）；全局缓存清空，参照构建自己编、自己发现 */
  await fs.rm(w.log, { force: true });
  await fs.rm(path.join(w.root, 'home', 'cache'), { recursive: true, force: true });
  const hook = `recipe.hooks.sketch.prebuild.1.pattern="${process.execPath.replace(/\\/g, '/')}" -e 0`;
  const s = await w.run('serial', { properties: [hook] });
  const serial = await w.events();
  assert.ok(index(serial, 'slow-end') < index(serial, 'compile clock.ino.cpp'), 'the reference build compiles the sketch after discovery');
  const bytes = (b, rel) => fs.readFile(path.join(b.buildDir, rel));
  assert.deepEqual(await bytes(r, 'sketch/clock.ino.cpp.o'), await bytes(s, 'sketch/clock.ino.cpp.o'));
  assert.deepEqual(r.artifacts.map((a) => [a.name, a.sha256]), s.artifacts.map((a) => [a.name, a.sha256]));
  assert.equal(await fs.readFile(path.join(r.buildDir, 'sketch/clock.ino.cpp.o.cmd'), 'utf8') !== '', true);

  /* 无改动重编：sketch 已是最新，不提前编译也不重编 */
  await fs.rm(w.log, { force: true });
  const again = await w.run('early');
  assert.deepEqual([again.compiled.sketch, again.compiled.restored.sketch], [0, 0]);
  assert.equal(index(await w.events(), 'compile clock.ino.cpp'), -1);
});

test('an early failure that a later library could change is not reported early: the sketch step decides with the final include set', async (t) => {
  /* Net 是库源文件发现才导入的，它提供 Net.h：__has_include(<Net.h>) 在最终 include 集下可能为真 */
  const w = await world('#if __has_include(<Net.h>)\n#endif\nvoid broken() { /* ITERB_BROKEN */ }');
  t.after(w.cleanup);
  await fs.writeFile(w.gate, ''); // 慢预处理直接放行：这里只看顺序
  const err = await w.run('a').then(() => null, (e) => e);
  const seen = await w.events();
  assert.equal(err?.code, 'COMMAND_FAILED');
  assert.match(err.details.stderr, /has no member named 'setMode'/);
  const fails = seen.filter((e) => e.what === 'compile-fail');
  assert.equal(fails.length, 2, 'compiled early, then again by the sketch step');
  assert.ok(index(seen, 'slow-end') < seen.lastIndexOf(fails[1]), 'the reported failure comes from the compile after discovery');
});

test('cancelling the build stops the early sketch compile and the discovery, leaving no processes behind', async (t) => {
  const w = await world('// ITERB_HANG_COMPILE');
  t.after(w.cleanup);
  const ac = new AbortController();
  const pending = w.run('a', { signal: ac.signal }).then(() => null, (e) => e);
  let seen = [];
  for (let i = 0; i < 400 && !(index(seen, 'compile-start') >= 0 && index(seen, 'slow-start') >= 0); i++) {
    await new Promise((r) => setTimeout(r, 25));
    seen = await w.events();
  }
  assert.ok(index(seen, 'compile-start') >= 0 && index(seen, 'slow-start') >= 0, 'the sketch compile and the slow discovery both started');
  assert.equal(index(seen, 'slow-end'), -1, 'they run at the same time');
  ac.abort();
  const err = await pending;
  assert.equal(err?.code, 'ABORTED');
  for (const e of await w.events()) assert.equal(alive(e.pid), false, `${e.what} (pid ${e.pid}) has exited`);
  assert.equal(index(await w.events(), 'slow-end'), -1);
  assert.equal(inflightProbes(), 0);
  assert.equal(inflightUnits(), 0);
});

test('concurrent device and simulation builds of one staged sketch compile it once during discovery; the other copies it (shared), the sketch phase starts when discovery ends', async (t) => {
  /* sketch 自己的发现预处理慢（约 5 s，超过入缓存的落定窗口：暂存的 .ino.cpp 能入缓存、能登记共用），编译挂到放行 */
  const phases = [];
  const w = await world('// ITERB_SLOW_PREPROCESS\n// ITERB_HANG_COMPILE\nint ok;', {
    sensorSource: '#include <Net.h>\nint sensor;\n', // 库源文件发现快：发现在提前编译挂着时结束
    onEvent: (e) => { if (e.type === 'phase') phases.push(`${e.variant}:${e.phase}`); },
  });
  t.after(async () => { await fs.writeFile(w.gate, ''); await w.cleanup(); });
  const both = Promise.all([w.run('device', { variant: 'device' }), w.run('sim', { variant: 'sim' })]);
  const started = async () => (await w.events()).filter((e) => e.what === 'compile-start').length;
  for (let i = 0; i < 600 && !(await started()); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(await started(), 1, 'one build compiles the sketch');
  /* 发现结束（慢的库源文件发现约 5 s 后放开）时两个构建都进入 sketch 阶段，提前编译还挂着 */
  for (let i = 0; i < 400 && !(phases.includes('device:sketch') && phases.includes('sim:sketch')); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(phases.includes('device:sketch') && phases.includes('sim:sketch'), 'both builds entered the sketch phase');
  assert.equal(index(await w.events(), 'compile clock.ino.cpp'), -1, 'the sketch phase starts while the early compile is still running');
  assert.equal(await started(), 1, 'the other build waits for it instead of compiling the same unit');
  await fs.writeFile(w.gate, '');
  const [d, s] = await both;
  const seen = await w.events();
  assert.equal(seen.filter((e) => e.what === 'compile clock.ino.cpp').length, 1, 'compiled once in total');
  assert.deepEqual([[d.compiled.sketch, d.compiled.shared.sketch], [s.compiled.sketch, s.compiled.shared.sketch]].sort(), [[0, 1], [1, 0]]);
  const bytes = (b) => fs.readFile(path.join(b.buildDir, 'sketch/clock.ino.cpp.o'));
  assert.deepEqual(await bytes(d), await bytes(s));
  assert.deepEqual(d.artifacts.map((a) => [a.name, a.sha256]), s.artifacts.map((a) => [a.name, a.sha256]));
  for (const b of [d, s]) assert.notEqual(await fs.readFile(path.join(b.buildDir, 'sketch/clock.ino.cpp.o.cmd'), 'utf8'), '');
  assert.equal(inflightUnits(), 0);
});

test('append invariant: an appended directory with a file named like a suffix of an opened file breaks it', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-append-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = (...p) => path.join(root, ...p);
  for (const d of ['p', 'sys/bits', 'clean', 'shadow/bits']) await fs.mkdir(dir(d), { recursive: true });
  await fs.writeFile(dir('src.cpp'), '#include <a.h>\n#include <bits/types.h>\n');
  await fs.writeFile(dir('p', 'a.h'), '#pragma once\n');
  await fs.writeFile(dir('sys/bits', 'types.h'), '#pragma once\n');
  await fs.writeFile(dir('clean', 'other.h'), '');
  await fs.writeFile(dir('shadow/bits', 'types.h'), '');
  const keyer = commandKeyer({ identity: 't', buildDir: dir('build') });
  const cmd = { includeDirs: [dir('p')] };
  const files = [dir('src.cpp'), dir('p', 'a.h'), dir('sys/bits', 'types.h')];
  assert.equal(await keyer.appendInvariant(cmd, files, [dir('clean')]), true);
  assert.equal(await keyer.appendInvariant(cmd, files, [dir('p')]), true, 'a directory already in the set is not appended');
  assert.equal(await keyer.appendInvariant(cmd, files, [dir('clean'), dir('shadow')]), false, 'shadow/bits/types.h would be found before the system header');
});

test('__has_include queries: literal operands only, found across a line continuation; computed operands cannot be listed', () => {
  assert.deepEqual(hasIncludeQueries('#include <a.h>\nint x;\n'), []);
  assert.deepEqual(hasIncludeQueries('#if __has_\\\ninclude(<b.h>)\n#endif\n'), [{ name: 'b.h', next: false }]);
  assert.deepEqual(hasIncludeQueries('#if __has_include_next("c.h")\n#endif\n'), [{ name: 'c.h', next: true }]);
  assert.deepEqual(hasIncludeQueries('// __has_include(<d.h>) in a comment\n'), []);
  assert.equal(hasIncludeQueries('#if __has_include(NAME)\n#endif\n'), null);
});
