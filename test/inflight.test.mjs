/**
 * [INPUT]: 依赖 core/jobs 的 jobLimit/processJobLimit，build/compile 的 compileUnits，build/objcache 的 createObjectCache/inflightUnits，
 *          build/discover 的 discoverLibraries/inflightProbes/SETTLE_MS，arduino/properties 的 PropertyMap；
 *          假编译器 / 假预处理器（现场生成的 node 脚本：--gate 文件出现前不结束、--failonce 标记被它取走时失败一次，每次启动记一行，并记启动时正在运行的假进程数）。
 * [OUTPUT]: 同一进程里并行构建的回归：冷缓存时两个 compileUnits 的共同单元只编译一次、另一边复制；直接键相同而源内容不同、或源文件入不了缓存时不等待（并行编译）；领头者编译失败或被取消时跟随者自己编、结果只属于自己；
 *           跟随者等待中被取消立即 ABORTED、登记随后全部解除；领头者的条目对跟随者不成立（嵌入了另一个构建目录）时跟随者自己编；
 *           jobs=1 两个构建共用单元不死锁；子进程并发数不超过共用的上限；取消、失败都归还槽；jobLimit 排队取消、重复归还、processJobLimit 先到者定尺寸；
 *           两个并行的依赖发现同一预处理只跑一次。
 * [POS]: test 的离线单元测试（不需要真实工具链）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { jobLimit, processJobLimit } from '../src/core/jobs.mjs';
import { compileUnits, unitCommand } from '../src/build/compile.mjs';
import { commandKeyer, createObjectCache, DEP_SETTLE_MS, inflightUnits } from '../src/build/objcache.mjs';
import { discoverLibraries, inflightProbes, SETTLE_MS } from '../src/build/discover.mjs';
import { PropertyMap } from '../src/arduino/properties.mjs';
import { buildProgress } from '../src/build/progress.mjs';

/* 假编译器：产物 = 选项 + 源文件内容（-g 时再嵌入源路径与 cwd），.d 只列源文件 */
const FAKECC = `
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2);
let src = null; let out = null; let gate = null; let failonce = null; let track = null; let debug = false; const opts = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-o') out = args[++i];
  else if (a.startsWith('--gate=')) gate = a.slice(7);
  else if (a.startsWith('--failonce=')) failonce = a.slice(11);
  else if (a.startsWith('--track=')) track = a.slice(8);
  else if (a === '-g') debug = true;
  else if (a.startsWith('-')) opts.push(a);
  else src = a;
}
const me = path.join(track, 'run-' + process.pid);
fs.writeFileSync(me, '');
fs.appendFileSync(path.join(track, 'starts'), path.basename(src) + '\\n');
fs.appendFileSync(path.join(track, 'peaks'), fs.readdirSync(track).filter((n) => n.startsWith('run-')).length + '\\n');
const finish = (code) => { fs.rmSync(me, { force: true }); process.exit(code); };
const go = () => {
  try { fs.renameSync(failonce, failonce + '.used'); process.stderr.write('injected failure'); return finish(1); } catch {}
  fs.writeFileSync(out, opts.join(' ') + '\\n' + fs.readFileSync(src, 'utf8') + (debug ? '\\nSRC=' + src + '\\nCWD=' + process.cwd() : ''));
  fs.writeFileSync(out.replace(/\\.o$/, '.d'), out.replace(/ /g, '\\\\ ') + ': ' + src.replace(/ /g, '\\\\ ') + '\\n');
  finish(0);
};
const born = Date.now();
const wait = () => (fs.existsSync(gate) ? go() : Date.now() - born > 60000 ? finish(2) : setTimeout(wait, 20)); // 用例失败没开闸也不留进程
wait();
`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = () => sleep(Math.max(DEP_SETTLE_MS, SETTLE_MS) + 100);

async function until(cond, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/* 一套世界：缓存根（每个用例独立，进程内登记按缓存根区分）、库源文件、假编译器、闸门与一次性失败标记 */
async function world(t, { flags = '', shared = ['a', 'b', 'c'] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-inflight-'));
  const at = (...p) => path.join(root, ...p);
  const w = { root, at, cache: at('cache'), lib: at('lib'), fake: at('tools', 'fakecc.cjs'), track: at('track'), gate: at('gate'), failonce: at('failonce') };
  for (const d of [w.lib, path.dirname(w.fake), w.track]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(w.fake, FAKECC);
  t.after(() => fs.writeFile(w.gate, '')); // 断言失败时也开闸，等着的构建与假编译器都能结束
  for (const n of shared) await fs.writeFile(path.join(w.lib, `${n}.cpp`), `int ${n};\n`);
  await settle();
  const lines = async (name) => (await fs.readFile(path.join(w.track, name), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  Object.assign(w, {
    starts: async () => (await lines('starts')).length,
    startsOf: async (name) => (await lines('starts')).filter((l) => l === name).length,
    peak: async () => Math.max(0, ...(await lines('peaks')).map(Number)),
    open: () => fs.writeFile(w.gate, ''),
    props: (buildDir) => new PropertyMap([
      ['build.path', buildDir],
      ['recipe.cpp.o.pattern', `"${process.execPath}" "${w.fake}" "--track=${w.track}" "--gate=${w.gate}" "--failonce=${w.failonce}" ${flags} {includes} "{source_file}" -o "{object_file}"`],
    ]),
    units: (buildDir, names = shared, dir = w.lib) => names.map((n) => ({ source: path.join(dir, `${n}.cpp`), includes: [], object: path.join(buildDir, 'libraries', 'L', `${n}.cpp.o`) })),
    /* 一个构建的一次编译阶段：本构建自己的缓存实例（与 build() 相同：每阶段新建），共用的并发上限 */
    compile: (buildDir, { units = w.units(buildDir), jobs = 4, slots, signal, tracker } = {}) => compileUnits(units, w.props(buildDir), {
      jobs, slots, signal, units: tracker, cache: createObjectCache({ root: w.cache, identity: 'pkg:arch@1.0', buildDir, immutableRoots: [path.dirname(process.execPath)] }) }),
  });
  return w;
}

/* 记录持有者峰值的并发上限 */
function observed(n) {
  const limit = jobLimit(n);
  let peak = 0;
  return {
    get peak() { return peak; }, get active() { return limit.active; }, get waiting() { return limit.waiting; },
    async acquire(signal, what) { const release = await limit.acquire(signal, what); peak = Math.max(peak, limit.active); return release; },
  };
}

const settled = (p) => p.then((value) => ({ value }), (error) => ({ error }));

test('two concurrent cold builds compile each shared unit once; the other build waits for it and copies it (shared, not a cache hit)', async (t) => {
  const w = await world(t);
  const slots = observed(4);
  const a = w.compile(w.at('device'), { slots }); const b = w.compile(w.at('sim'), { slots });
  await until(async () => (await w.starts()) >= 3, 'the three leader compiles');
  await sleep(400);
  assert.equal(await w.starts(), 3, 'while the leaders run, the other build waits instead of spawning its own compilers');
  assert.equal(inflightUnits(), 3);
  await w.open();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.compiled + rb.compiled, 3);
  assert.equal(ra.shared + rb.shared, 3, 'the follower waited for the leaders: shared');
  assert.equal(ra.restored + rb.restored, 0, 'nothing was in the cache before');
  for (const n of ['a', 'b', 'c']) assert.equal(await w.startsOf(`${n}.cpp`), 1, `${n}.cpp compiled exactly once`);
  for (const [x, y] of w.units(w.at('device')).map((u, i) => [u.object, w.units(w.at('sim'))[i].object])) {
    assert.ok((await fs.readFile(x)).equals(await fs.readFile(y)), 'restored object is byte-identical');
  }
  assert.equal(inflightUnits(), 0, 'registry empty');
  assert.deepEqual([slots.active, slots.waiting], [0, 0]);
});

test('leader compile failure: the follower compiles itself and reports its own result', async (t) => {
  const w = await world(t, { shared: ['a'] });
  const slots = observed(4);
  await fs.writeFile(w.failonce, '');
  const a = settled(w.compile(w.at('device'), { slots }));
  await until(async () => (await w.starts()) >= 1, 'leader start');
  const b = w.compile(w.at('sim'), { slots });
  await sleep(300);
  assert.equal(await w.starts(), 1, 'follower waits');
  await w.open();
  const ra = await a;
  assert.match(String(ra.error?.message), /compile a\.cpp failed/);
  const rb = await b;
  assert.deepEqual([rb.compiled, rb.restored], [1, 0], 'the follower compiled the unit itself');
  assert.equal(await w.starts(), 2);
  assert.equal(inflightUnits(), 0);
  assert.deepEqual([slots.active, slots.waiting], [0, 0], 'the failed compile released its slot');
});

test('leader cancelled: the follower is unaffected and compiles itself', async (t) => {
  const w = await world(t, { shared: ['a'] });
  const slots = observed(4);
  const ctl = new AbortController();
  const a = settled(w.compile(w.at('device'), { slots, signal: ctl.signal }));
  await until(async () => (await w.starts()) >= 1, 'leader start');
  const b = settled(w.compile(w.at('sim'), { slots }));
  await sleep(300);
  ctl.abort('user-stop');
  assert.ok((await a).error, 'the cancelled build fails');
  await until(async () => (await w.starts()) === 2, 'the follower starts its own compile');
  await w.open();
  const rb = await b;
  assert.equal(rb.error, undefined, 'the leader cancellation is not propagated');
  assert.deepEqual([rb.value.compiled, rb.value.restored], [1, 0]);
  assert.equal(inflightUnits(), 0);
  assert.deepEqual([slots.active, slots.waiting], [0, 0], 'the killed compile released its slot');
});

test('follower cancelled while waiting: rejects promptly with ABORTED, the leader finishes, the registry ends empty', async (t) => {
  const w = await world(t, { shared: ['a'] });
  const slots = observed(4);
  const a = w.compile(w.at('device'), { slots });
  await until(async () => (await w.starts()) >= 1, 'leader start');
  const ctl = new AbortController();
  const b = settled(w.compile(w.at('sim'), { slots, signal: ctl.signal }));
  await sleep(200);
  const t0 = Date.now();
  ctl.abort('user-stop');
  const rb = await b;
  assert.equal(rb.error?.code, 'ABORTED');
  assert.ok(Date.now() - t0 < 1000, 'did not wait for the leader');
  assert.equal(inflightUnits(), 1, 'the leader is still registered');
  await w.open();
  assert.deepEqual([(await a).compiled, await w.starts()], [1, 1], 'the cancelled follower never spawned a compiler');
  assert.equal(inflightUnits(), 0);
  assert.deepEqual([slots.active, slots.waiting], [0, 0]);
});

test('the leader\'s entry does not apply to the follower (object embeds the other build directory): the follower compiles', async (t) => {
  const w = await world(t, { flags: '-g', shared: [] });
  const staged = (b) => [{ source: path.join(b, 'sketch', 'proj.ino.cpp'), includes: [], object: path.join(b, 'sketch', 'proj.ino.cpp.o') }];
  for (const b of [w.at('device'), w.at('sim')]) {
    await fs.mkdir(path.join(b, 'sketch'), { recursive: true });
    await fs.writeFile(staged(b)[0].source, 'int main;\n');
  }
  await settle();
  const a = w.compile(w.at('device'), { units: staged(w.at('device')) });
  await until(async () => (await w.starts()) >= 1, 'leader start');
  const b = w.compile(w.at('sim'), { units: staged(w.at('sim')) });
  await sleep(300);
  assert.equal(await w.starts(), 1, 'same direct key: the second build waits');
  await w.open();
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual([ra.compiled, rb.compiled, rb.restored], [1, 1, 0]);
  const manifests = (await fs.readdir(w.cache, { recursive: true })).filter((k) => k.endsWith('manifest.json'));
  assert.equal(manifests.length, 2, 'one entry per embedded build directory');
  assert.equal(inflightUnits(), 0);
});

test('same direct key, different source content (device/sim staged sketches): no waiting, both compile concurrently', async (t) => {
  const w = await world(t, { shared: [] });
  const staged = (b) => [{ source: path.join(b, 'sketch', 'proj.ino.cpp'), includes: [], object: path.join(b, 'sketch', 'proj.ino.cpp.o') }];
  for (const b of [w.at('iterb'), w.at('iterb-sim')]) {
    await fs.mkdir(path.join(b, 'sketch'), { recursive: true });
    /* 真实暂存的 .ino.cpp：#line 里是各自构建目录的绝对路径 */
    await fs.writeFile(staged(b)[0].source, `#line 1 "${staged(b)[0].source}"\nvoid setup() {}\n`);
  }
  await settle();
  const keyOf = (b) => createObjectCache({ root: w.cache, identity: 'pkg:arch@1.0', buildDir: b, immutableRoots: [path.dirname(process.execPath)] })
    .key(unitCommand(w.props(b), staged(b)[0]), staged(b)[0].source);
  assert.equal(await keyOf(w.at('iterb')), await keyOf(w.at('iterb-sim')), 'the scenario: the direct keys are equal');
  const a = w.compile(w.at('iterb'), { units: staged(w.at('iterb')) });
  const b = w.compile(w.at('iterb-sim'), { units: staged(w.at('iterb-sim')) });
  await until(async () => (await w.starts()) >= 2, 'both compilers running at once (no serialisation)');
  assert.equal(inflightUnits(), 2, 'two distinct in-flight identities');
  await w.open();
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual([ra.compiled, rb.compiled], [1, 1]);
  assert.equal(inflightUnits(), 0);
});

/* 等并行构建 ≠ 缓存命中：跟随者等的时候报 waiting / waitingFor（被等的构建 variant），等完记 shared；之后的构建才是真正的缓存命中（restored） */
test('a unit copied after waiting for a concurrent build is reported as shared (with who it waited for), not as a cache hit', async (t) => {
  const w = await world(t);
  const tracked = (variant) => {
    const events = [];
    const progress = buildProgress({ phase() {}, units: (e) => events.push(e) }, { variant, sketch: 's', fqbn: 'x:y:z', intervalMs: 0 });
    return { events, tracker: progress.units('libraries', 3) };
  };
  const dev = tracked('device'); const sim = tracked('sim');
  const a = w.compile(w.at('device'), { tracker: dev.tracker });
  await until(async () => (await w.starts()) >= 3, 'the device build leads all three compiles');
  const b = w.compile(w.at('sim'), { tracker: sim.tracker });
  await until(async () => sim.events.at(-1)?.waiting === 3, 'the simulation build reports three waiting units');
  assert.deepEqual(sim.events.at(-1).waitingFor, ['device']);
  assert.deepEqual([sim.events.at(-1).done, sim.events.at(-1).restored, sim.events.at(-1).shared], [0, 0, 0]);
  await w.open();
  const [ra, rb] = await Promise.all([a, b]);
  dev.tracker.finish(); sim.tracker.finish();
  assert.deepEqual([ra.compiled, ra.restored, ra.shared], [3, 0, 0]);
  assert.deepEqual([rb.compiled, rb.restored, rb.shared], [0, 0, 3]);
  const last = sim.events.at(-1);
  assert.deepEqual([last.done, last.total, last.compiled, last.restored, last.shared, last.upToDate, last.waiting, last.waitingFor], [3, 3, 0, 0, 3, 0, 0, []]);
  const later = await w.compile(w.at('third'));
  assert.deepEqual([later.compiled, later.restored, later.shared], [0, 3, 0], 'a build after them finds the units in the cache: restored');
  assert.equal(inflightUnits(), 0);
});

test('a unit whose source cannot be stored (written within the settle window) is never waited for', async (t) => {
  const w = await world(t, { shared: [] });
  await fs.writeFile(path.join(w.lib, 'fresh.cpp'), 'int fresh;\n'); // 不等：入不了缓存，领头者不会 store
  const units = (b) => w.units(b, ['fresh']);
  const a = w.compile(w.at('device'), { units: units(w.at('device')) });
  const b = w.compile(w.at('sim'), { units: units(w.at('sim')) });
  await until(async () => (await w.starts()) >= 2, 'both compilers running at once');
  assert.equal(inflightUnits(), 0, 'nothing registered');
  await w.open();
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual([ra.compiled, rb.compiled], [1, 1]);
});

test('jobs=1: two builds sharing units do not deadlock and never run more than one compiler', async (t) => {
  const w = await world(t);
  await w.open();
  const slots = observed(1);
  const both = Promise.all([w.compile(w.at('device'), { slots, jobs: 1 }), w.compile(w.at('sim'), { slots, jobs: 1 })]);
  const [ra, rb] = await Promise.race([both, sleep(60_000).then(() => { throw new Error('deadlock'); })]);
  assert.deepEqual([ra.compiled + rb.compiled, ra.restored + ra.shared + rb.restored + rb.shared], [3, 3]);
  assert.equal(slots.peak, 1);
  assert.equal(await w.peak(), 1, 'one compiler process at a time');
  assert.deepEqual([slots.active, slots.waiting], [0, 0]);
});

test('the shared limit caps compiler processes across concurrent builds', async (t) => {
  const w = await world(t, { shared: ['a', 'b', 'c', 'x1', 'y1', 'z1', 'x2', 'y2', 'z2'] });
  await w.open();
  const slots = observed(2);
  const own = (b, s) => w.units(w.at(b), ['a', 'b', 'c', ...s]);
  const [ra, rb] = await Promise.all([
    w.compile(w.at('device'), { slots, jobs: 6, units: own('device', ['x1', 'y1', 'z1']) }),
    w.compile(w.at('sim'), { slots, jobs: 6, units: own('sim', ['x2', 'y2', 'z2']) }),
  ]);
  assert.equal(ra.compiled + rb.compiled, 9, '3 shared once + 3 + 3 own');
  assert.ok(slots.peak <= 2, `slot peak ${slots.peak}`);
  assert.ok((await w.peak()) <= 2, `process peak ${await w.peak()}`);
  assert.deepEqual([slots.active, slots.waiting], [0, 0]);
});

test('jobLimit: queued acquire is cancellable, release is idempotent; processJobLimit keeps the first size', async () => {
  const limit = jobLimit(1);
  const release = await limit.acquire();
  const ctl = new AbortController();
  const queued = limit.acquire(ctl.signal, 'compile x');
  assert.equal(limit.waiting, 1);
  ctl.abort('user-stop');
  await assert.rejects(queued, (e) => e.code === 'ABORTED');
  assert.equal(limit.waiting, 0, 'the cancelled request left the queue');
  const next = limit.acquire();
  release(); release();
  const r2 = await next;
  assert.equal(limit.active, 1, 'double release did not free a second slot');
  r2();
  assert.equal(limit.active, 0);
  await assert.rejects(limit.acquire(AbortSignal.abort('gone')), (e) => e.code === 'ABORTED');
  const first = processJobLimit(3);
  assert.equal(processJobLimit(8), first);
  assert.equal(first.size, 3);
});

/* 假预处理器：--gate 出现前不结束；按 -I 找 #include <h>，缺了就像 GCC 报 fatal error；-H 时列出打开的头文件；每次调用记一行（源文件 + include 目录） */
const FAKEPP = `
const fs = require('node:fs'); const path = require('node:path');
const [gate, calls, ...rest] = process.argv.slice(2);
const src = rest.filter((a) => !a.startsWith('-')).pop();
const dirs = rest.filter((a) => a.startsWith('-I')).map((a) => a.slice(2));
fs.appendFileSync(calls, path.basename(src) + ' ' + dirs.map((d) => path.basename(d)).join(',') + '\\n');
const go = () => {
  for (const line of fs.readFileSync(src, 'utf8').split('\\n')) {
    const m = /^#include <([^>]+)>$/.exec(line.trim());
    if (!m) continue;
    const d = dirs.find((x) => fs.existsSync(path.join(x, m[1])));
    if (!d) { process.stderr.write(src + ':1:10: fatal error: ' + m[1] + ': No such file or directory\\n'); process.exit(1); }
    if (rest.includes('-H')) process.stderr.write('. ' + path.join(d, m[1]) + '\\n');
  }
  process.exit(0);
};
const born = Date.now();
const wait = () => (fs.existsSync(gate) ? go() : Date.now() - born > 60000 ? process.exit(2) : setTimeout(wait, 20));
wait();
`;

test('two concurrent cold library discoveries run each preprocessing step once', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-inflight-disc-'));
  const at = (...p) => path.join(root, ...p);
  t.after(() => fs.writeFile(at('gate'), '').catch(() => {}));
  for (const d of ['core', 'sketch', 'libs/Wire', 'libs/Bus']) await fs.mkdir(at(d), { recursive: true });
  await fs.writeFile(at('fake.cjs'), FAKEPP);
  await fs.writeFile(at('core', 'Arduino.h'), '');
  await fs.writeFile(at('sketch', 'main.cpp'), '#include <Arduino.h>\n#include <Wire.h>\n#include <Bus.h>\nvoid setup() {}\n');
  const lib = async (name) => {
    await fs.writeFile(at('libs', name, `${name}.h`), '');
    await fs.writeFile(at('libs', name, 'library.properties'), `name=${name}\nversion=1.0.0\n`);
    return { name, version: '1.0.0', dir: at('libs', name), srcDir: at('libs', name), recursive: false, location: 'user' };
  };
  const libs = { Wire: await lib('Wire'), Bus: await lib('Bus') };
  await settle();
  const discover = (buildDir) => {
    const props = new PropertyMap([
      ['build.path', buildDir],
      ['recipe.preproc.macros', `"${process.execPath}" "${at('fake.cjs')}" "${at('gate')}" "${at('calls')}" -E {includes} "{source_file}"`],
    ]);
    return fs.mkdir(buildDir, { recursive: true }).then(() => discoverLibraries({ props, sources: [at('sketch', 'main.cpp')], baseIncludes: [at('core')],
      resolver: { resolve: (h) => libs[h.replace(/\.h$/, '')] ?? null }, buildDir, log: { verbose() {}, step() {} }, jobs: 2, slots: jobLimit(2),
      keyer: commandKeyer({ identity: 'pkg:arch@1.0', buildDir }), cacheRoot: at('discovery') }));
  };
  const both = Promise.all([discover(at('device')), discover(at('sim'))]);
  await sleep(400);
  await fs.writeFile(at('gate'), '');
  const [ra, rb] = await both;
  assert.deepEqual(ra.libraries.map((l) => l.name), ['Wire', 'Bus']);
  assert.deepEqual(rb.libraries.map((l) => l.name), ['Wire', 'Bus']);
  const calls = (await fs.readFile(at('calls'), 'utf8')).split('\n').filter(Boolean);
  assert.ok(calls.length > 0);
  assert.equal(new Set(calls).size, calls.length, `each (source, include set) preprocessed once: ${calls.join(' | ')}`);
  assert.equal(inflightProbes(), 0);
});

test('discovery progress: a file whose preprocessing was waited for from a concurrent build is shared, the leader probed it', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-inflight-discprog-'));
  const at = (...p) => path.join(root, ...p);
  t.after(() => fs.writeFile(at('gate'), '').catch(() => {}));
  for (const d of ['core', 'sketch']) await fs.mkdir(at(d), { recursive: true });
  await fs.writeFile(at('fake.cjs'), FAKEPP);
  await fs.writeFile(at('core', 'Arduino.h'), '');
  await fs.writeFile(at('sketch', 'main.cpp'), '#include <Arduino.h>\nvoid setup() {}\n');
  await settle();
  const discover = (buildDir, variant) => {
    const events = [];
    const progress = buildProgress({ discovery: (e) => events.push(e) }, { variant, sketch: 'main', fqbn: 'x:y:z', intervalMs: 0 }).discovery();
    const props = new PropertyMap([
      ['build.path', buildDir],
      ['recipe.preproc.macros', `"${process.execPath}" "${at('fake.cjs')}" "${at('gate')}" "${at('calls')}" -E {includes} "{source_file}"`],
    ]);
    const done = fs.mkdir(buildDir, { recursive: true }).then(() => discoverLibraries({ props, sources: [at('sketch', 'main.cpp')], baseIncludes: [at('core')],
      resolver: { resolve: () => null }, buildDir, log: { verbose() {}, step() {} }, jobs: 2, slots: jobLimit(2),
      keyer: commandKeyer({ identity: 'pkg:arch@1.0', buildDir }), cacheRoot: at('discovery'), progress })).then((r) => { progress.finish(); return r; });
    return { events, done };
  };
  const dev = discover(at('device'), 'device');
  await until(async () => (await fs.readFile(at('calls'), 'utf8').catch(() => '')).length > 0, 'the device discovery preprocessing');
  const sim = discover(at('sim'), 'sim');
  await sleep(300);
  assert.equal(sim.events.at(-1)?.current, 'main.cpp', 'the simulation discovery waits on main.cpp');
  await fs.writeFile(at('gate'), '');
  await Promise.all([dev.done, sim.done]);
  const last = (e) => e.at(-1);
  assert.deepEqual([last(dev.events).done, last(dev.events).total, last(dev.events).probed, last(dev.events).shared, last(dev.events).cached], [1, 1, 1, 0, 0]);
  assert.deepEqual([last(sim.events).done, last(sim.events).total, last(sim.events).probed, last(sim.events).shared, last(sim.events).cached], [1, 1, 0, 1, 0]);
  assert.equal((await fs.readFile(at('calls'), 'utf8')).split('\n').filter(Boolean).length, 1, 'preprocessed once');
  assert.equal(inflightProbes(), 0);
});
