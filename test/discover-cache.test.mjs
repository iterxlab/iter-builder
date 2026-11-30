/**
 * [INPUT]: 依赖 build/discover 的 discoverLibraries、arduino/properties 的 PropertyMap；假预处理器（node 脚本）按 -I 目录找 #include（含 #define/#if、"" 包含、-H 追踪），记录调用次数。
 * [OUTPUT]: 依赖发现缓存的回归：没跑完的预处理（异常终止）让构建失败且不入缓存，环境恢复后改一行即正确导入库；
 *           编译器报错但不缺头文件时继续、不入缓存；同环境只改普通代码命中缓存（零预处理）；库原地换版本、换安装位置都不复用旧结论；
 *           最后一条其他指令之后的 #define 改了零预处理、喂给 #if 的 #define 改了重新解析；源文件经头文件再次包含自己时按整份骨架判断；
 *           被后来导入的库作废的推测结论也入缓存（无改动重编零预处理）；推测链走错（死分支里的 #include）不改变结果。
 *           改内嵌网页（原始字符串）里的 CSS 零预处理；全局缓存跨项目和设备/仿真路径零预处理复用；本地头文件内容、新增遮蔽头文件与编译宏变化重新解析。
 * [POS]: test 的离线单元测试（不需要真实工具链）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverLibraries, SETTLE_MS } from '../src/build/discover.mjs';
import { PropertyMap } from '../src/arduino/properties.mjs';
import { commandKeyer } from '../src/build/objcache.mjs';

/* 假预处理器：mode 文件决定行为（ok / crash / diag），每次调用往 calls 文件追加一行（含源文件名）。
 * 按顺序处理 #define NAME VALUE、#if NAME|数字|__has_include(<h>) … #endif、#include <h>/"h"/宏名（"" 先找所在目录），每个文件最多进入两次（允许自包含）；
 * calls 每行 = 源文件名 + 空格 + 逗号分隔的 -I 目录名（只取最后一段）；
 * 带 -H 时像 GCC 一样在 stderr 每行列出打开的头文件（点数 = 深度） */
const FAKE = `
const fs = require('node:fs'); const path = require('node:path');
const [mode, calls, ...rest] = process.argv.slice(2);
const src = rest.filter((a) => !a.startsWith('-')).pop();
fs.appendFileSync(calls, path.basename(src) + ' ' + rest.filter((a) => a.startsWith('-I')).map((a) => path.basename(a.slice(2))).join(',') + '\\n');
const m = fs.existsSync(mode) ? fs.readFileSync(mode, 'utf8').trim() : 'ok';
if (m === 'crash') { if (process.platform === 'win32') process.exit(0xC0000005); else process.kill(process.pid, 'SIGKILL'); }
if (m === 'diag') { process.stderr.write('main.cpp:3:2: error: #error "boom"\\n'); process.exit(1); }
const dirs = rest.filter((a) => a.startsWith('-I')).map((a) => a.slice(2));
const trace = rest.includes('-H');
const macros = new Map(rest.filter((a) => a.startsWith('-D')).map((a) => { const [k, v = '1'] = a.slice(2).split('='); return [k, v]; })); const entered = new Map();
const visit = (file, level) => {
  const n = (entered.get(file) ?? 0) + 1;
  if (n > 2) return;
  entered.set(file, n);
  if (level > 0 && trace) process.stderr.write('.'.repeat(level) + ' ' + file + '\\n');
  const open = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\\n')) {
    const t = line.trim(); const live = open.every(Boolean); let x;
    const find = (q, h) => (q === '"' ? [path.dirname(file)] : []).concat(dirs).find((y) => fs.existsSync(path.join(y, h)));
    if ((x = /^#if __has_include\\(([<"])([^>"]+)[>"]\\)$/.exec(t))) { open.push(live && Boolean(find(x[1], x[2]))); continue; }
    if ((x = /^#if (\\w+)$/.exec(t))) { open.push(live && (/^\\d+$/.test(x[1]) ? x[1] : macros.get(x[1]) ?? '0') !== '0'); continue; }
    if (t === '#endif') { open.pop(); continue; }
    if (!live) continue;
    if ((x = /^#define (\\w+) ?(.*)$/.exec(t))) { macros.set(x[1], x[2] || '1'); continue; }
    const named = /^#include (\\w+)$/.exec(t); // 宏算出的名字：#define CFG <x.h> 之后 #include CFG
    x = named ? /^([<"])([^>"]+)[>"]$/.exec(macros.get(named[1]) ?? '') : /^#include ([<"])([^>"]+)[>"]$/.exec(t);
    if (x) {
      const h = x[2];
      const d = find(x[1], h);
      if (!d) { process.stderr.write(file + ':1:10: fatal error: ' + h + ': No such file or directory\\n'); process.exit(1); }
      visit(path.join(d, h), level + 1);
    }
  }
};
visit(src, 0);
`;

/* 依赖（被 #include 的可变文件）要在发现开始前 SETTLE_MS 就写完才入缓存（ctime 无法回拨）：夹具写完等过这段时间 */
const settle = () => new Promise((r) => setTimeout(r, SETTLE_MS + 100));

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-discover-'));
  const at = (...p) => path.join(root, ...p);
  for (const d of ['core', 'build', 'sketch', 'libs/Wire', 'libs/Bus', 'home-b/libs/Wire']) await fs.mkdir(at(d), { recursive: true });
  await fs.writeFile(at('fake.cjs'), FAKE);
  await fs.writeFile(at('core', 'Arduino.h'), '');
  await fs.writeFile(at('sketch', 'main.cpp'), '#include <Arduino.h>\n#include <Wire.h>\nvoid setup() {}\n');
  const lib = async (dir, name, version, body = '') => {
    await fs.writeFile(path.join(dir, `${name}.h`), body);
    await fs.writeFile(path.join(dir, 'library.properties'), `name=${name}\nversion=${version}\n`);
    return { name, version, dir, srcDir: dir, recursive: false, location: 'user' };
  };
  const libs = { Wire: await lib(at('libs/Wire'), 'Wire', '1.0.0'), Bus: await lib(at('libs/Bus'), 'Bus', '1.0.0') };
  const props = new PropertyMap([
    ['build.path', at('build')],
    ['recipe.preproc.macros', `"${process.execPath}" "${at('fake.cjs')}" "${at('mode')}" "${at('calls')}" -E {includes} "{source_file}"`],
  ]);
  const calls = async () => (await fs.readFile(at('calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  const log = { verbose() {}, step() {} };
  const discover = (lookup = libs) => discoverLibraries({ props, sources: [at('sketch', 'main.cpp')], baseIncludes: [at('core')],
    resolver: { resolve: (h) => lookup[h.replace(/\.h$/, '')] ?? null }, buildDir: at('build'), log, jobs: 2 });
  await settle();
  return { root, at, libs, lib, props, calls, discover, settle, mode: (m) => fs.writeFile(at('mode'), m) };
}

test('an unfinished preprocessing run fails the build and is never cached as "nothing missing"', async () => {
  const f = await fixture();
  await f.mode('crash');
  await assert.rejects(f.discover(), (e) => /discover main\.cpp failed/.test(e.message));
  await f.mode('ok');
  await fs.appendFile(f.at('sketch', 'main.cpp'), 'void loop() { int a = 1; }\n'); // 改一行普通代码：骨架不变
  const r = await f.discover();
  assert.deepEqual(r.libraries.map((l) => l.name), ['Wire'], 'Wire must be imported once the toolchain runs again');
  await fs.rm(f.root, { recursive: true, force: true });
});

test('a compiler diagnostic that is not a missing header continues but is re-checked next time', async () => {
  const f = await fixture();
  await f.mode('diag');
  assert.deepEqual((await f.discover()).libraries, []);
  await f.mode('ok');
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Wire']);
  await fs.rm(f.root, { recursive: true, force: true });
});

test('same environment, ordinary edit: discovery is served from cache without preprocessing', async () => {
  const f = await fixture();
  await f.discover();
  const before = await f.calls();
  await fs.appendFile(f.at('sketch', 'main.cpp'), 'void loop() { delay(10); }\n');
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Wire']);
  assert.equal(await f.calls(), before, 'no preprocessor run');
  await fs.rm(f.root, { recursive: true, force: true });
});

test('editing CSS inside an embedded web page (raw string) needs no preprocessing', async () => {
  const f = await fixture();
  const page = (color) => ['#include <Arduino.h>', 'const char html[] = R"rawliteral(', '<style>', `#stop{background:${color}}`, '/* page */', ')rawliteral";',
    '#include <Wire.h>', 'void setup() {}', ''].join('\n');
  await fs.writeFile(f.at('sketch', 'main.cpp'), page('#7a2530'));
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Wire']);
  const before = await f.calls();
  await fs.writeFile(f.at('sketch', 'main.cpp'), page('#00ff00'));
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Wire']);
  assert.equal(await f.calls(), before, 'no preprocessor run');
  await fs.rm(f.root, { recursive: true, force: true });
});

test('a library upgraded in place (same dir, new version) does not reuse the old result', async () => {
  const f = await fixture();
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Wire']);
  /* Wire 2.0 的头文件改为依赖 Bus：旧结论“main.cpp 在 Wire 目录下不缺头文件”不再成立 */
  const wire2 = await f.lib(f.at('libs/Wire'), 'Wire', '2.0.0', '#include <Bus.h>\n');
  assert.deepEqual((await f.discover({ ...f.libs, Wire: wire2 })).libraries.map((l) => l.name), ['Wire', 'Bus']);
  await fs.rm(f.root, { recursive: true, force: true });
});

test('a build dir copied from another install location re-discovers against the current libraries', async () => {
  const f = await fixture();
  await f.discover();
  const before = await f.calls();
  const moved = { ...f.libs, Wire: await f.lib(f.at('home-b/libs/Wire'), 'Wire', '1.0.0') };
  const r = await f.discover(moved);
  assert.deepEqual(r.libraries.map((l) => l.dir), [f.at('home-b/libs/Wire')]);
  assert.ok((await f.calls()) > before, 'new include dirs → new keys → real preprocessing');
  await fs.rm(f.root, { recursive: true, force: true });
});

/* 在 fixture 里再加几个库（目录 libs/<name>，头文件体 body，可选源文件 cpp） */
async function addLib(f, name, body = '', cpp = null) {
  await fs.mkdir(f.at('libs', name), { recursive: true });
  const lib = await f.lib(f.at('libs', name), name, '1.0.0', body);
  if (cpp !== null) await fs.writeFile(f.at('libs', name, `${name}.cpp`), cpp);
  return lib;
}

test('a #define after the last #include / conditional keeps the resolution; one that feeds an #if re-resolves', async () => {
  const f = await fixture();
  await fs.writeFile(f.at('sketch', 'main.cpp'), '#include <Arduino.h>\n#include <Wire.h>\n#define RATE 10\nvoid setup() {}\n');
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Wire']);
  const before = await f.calls();
  await fs.writeFile(f.at('sketch', 'main.cpp'), '#include <Arduino.h>\n#include <Wire.h>\n#define RATE 20\n#define EXTRA 1\nvoid setup() {}\n');
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Wire']);
  assert.equal(await f.calls(), before, 'trailing defines cannot change which header is missing: no preprocessor run');

  const gated = (on) => `#include <Arduino.h>\n#define USE_BUS ${on}\n#if USE_BUS\n#include <Bus.h>\n#endif\n#include <Wire.h>\n`;
  await fs.writeFile(f.at('sketch', 'main.cpp'), gated(0));
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Wire']);
  await fs.writeFile(f.at('sketch', 'main.cpp'), gated(1));
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Bus', 'Wire'], 'a define that toggles an #include must invalidate');
  await fs.rm(f.root, { recursive: true, force: true });
});

test('a source that is included again (through a header) keys on its whole skeleton', async () => {
  const f = await fixture();
  /* main.cpp → again.h → main.cpp：内层那遍的末尾 #define 在外层 #if FLAG 之前生效 */
  await fs.writeFile(f.at('sketch', 'again.h'), '#include "main.cpp"\n');
  const main = (flag) => `#include <Arduino.h>\n#include "again.h"\n#if FLAG\n#include <Bus.h>\n#endif\n#define FLAG ${flag}\n`;
  await fs.writeFile(f.at('sketch', 'main.cpp'), main(0));
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), []);
  await fs.writeFile(f.at('sketch', 'main.cpp'), main(1));
  assert.deepEqual((await f.discover()).libraries.map((l) => l.name), ['Bus']);
  await fs.rm(f.root, { recursive: true, force: true });
});

test('speculation superseded by a later library is cached too: an unchanged rebuild runs no preprocessor', async () => {
  const f = await fixture();
  /* A.cpp 与 B.cpp 都要 C：B.cpp 按导入 C 之前的快照推测过，导入 C 之后要按新快照重算 */
  const libs = { ...f.libs, A: await addLib(f, 'A', '', '#include <C.h>\n'), B: await addLib(f, 'B', '', '#include <C.h>\n'), C: await addLib(f, 'C') };
  await f.settle();
  await fs.writeFile(f.at('sketch', 'main.cpp'), '#include <Arduino.h>\n#include <A.h>\n#include <B.h>\n');
  assert.deepEqual((await f.discover(libs)).libraries.map((l) => l.name), ['A', 'B', 'C']);
  const before = await f.calls();
  assert.deepEqual((await f.discover(libs)).libraries.map((l) => l.name), ['A', 'B', 'C']);
  assert.equal(await f.calls(), before, 'every conclusive result of the first build is reused');
  await fs.rm(f.root, { recursive: true, force: true });
});

test('a wrongly predicted chain (an #include in a dead branch) does not change the result', async () => {
  const f = await fixture();
  const libs = { ...f.libs, Gate: await addLib(f, 'Gate'), Wire: await f.lib(f.at('libs/Wire'), 'Wire', '1.0.0', '#if 0\n#include <Bus.h>\n#endif\n') };
  await fs.writeFile(f.at('sketch', 'main.cpp'), '#include <Arduino.h>\n#include <Wire.h>\n#if 0\n#include <Bus.h>\n#endif\n#include <Gate.h>\n');
  assert.deepEqual((await f.discover(libs)).libraries.map((l) => l.name), ['Wire', 'Gate']);
  await fs.rm(f.root, { recursive: true, force: true });
});

/* 与实际 build 相同的规范化作用域；分别使用不同的 sketch/build 路径和本地缓存，共享全局 discovery。 */
async function sharedProject(f, name, source, header = '') {
  const sketchDir = f.at(name, 'sketch'); const buildDir = f.at(name, '构建');
  await fs.mkdir(sketchDir, { recursive: true }); await fs.mkdir(buildDir, { recursive: true });
  await fs.writeFile(path.join(sketchDir, 'main.cpp'), source);
  await fs.writeFile(path.join(sketchDir, 'config.h'), header);
  return {
    sketchDir, buildDir,
    discover: async (flags = '') => {
      const props = f.props.clone(); props.set('build.path', buildDir);
      props.set('recipe.preproc.macros', `${props.get('recipe.preproc.macros')} ${flags}`);
      return discoverLibraries({ props, sources: [path.join(sketchDir, 'main.cpp')], baseIncludes: [f.at('core')],
        resolver: { resolve: (h) => f.libs[h.replace(/\.h$/, '')] ?? null }, buildDir, log: { verbose() {}, step() {} }, jobs: 2,
        keyer: commandKeyer({ identity: 'test-platform@1', buildDir, sketchDir, sketchForms: [sketchDir] }), cacheRoot: f.at('cache') });
    },
  };
}

test('global discovery is reused immediately by a simulation build and another project', async (t) => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const source = '#include <Arduino.h>\n#include "config.h"\n#include <Wire.h>\n';
  const projects = await Promise.all(['device', 'simulation', '另一个项目'].map((n) => sharedProject(f, n, source)));
  await settle();
  assert.deepEqual((await projects[0].discover()).libraries.map((l) => l.name), ['Wire']);
  const before = await f.calls();
  for (const p of projects.slice(1)) {
    assert.deepEqual((await p.discover()).libraries.map((l) => l.name), ['Wire']);
    assert.equal(await f.calls(), before, 'new build directories need no preprocessing');
  }
});

test('shared discovery rechecks local header contents, new shadow headers and compiler macros', async (t) => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const source = '#include "config.h"\n#if USE_BUS\n#include <Bus.h>\n#endif\n#include "Wire.h"\n';
  const a = await sharedProject(f, 'a', source, '#define USE_BUS 0\n');
  const b = await sharedProject(f, 'b', source, '#define USE_BUS 1\n');
  await settle();
  assert.deepEqual((await a.discover()).libraries.map((l) => l.name), ['Wire']);
  let before = await f.calls();
  assert.deepEqual((await b.discover()).libraries.map((l) => l.name), ['Bus', 'Wire']);
  assert.ok(await f.calls() > before, 'different local contents invalidate the shared entry');
  await fs.writeFile(path.join(a.sketchDir, 'Wire.h'), '');
  assert.deepEqual((await a.discover()).libraries.map((l) => l.name), [], 'a new local header shadows the library');
  await fs.writeFile(path.join(a.sketchDir, 'config.h'), ''); await settle();
  assert.deepEqual((await a.discover('-DUSE_BUS=0')).libraries.map((l) => l.name), []);
  before = await f.calls();
  assert.deepEqual((await a.discover('-DUSE_BUS=1')).libraries.map((l) => l.name), ['Bus']);
  assert.ok(await f.calls() > before, 'compiler definitions are part of the key');
});

/* 库源文件的发现结论跨项目共用：项目导入的库不同（include 集不同）时，只要多出的目录不改变任何查找就命中 */
async function libProject(f, name, source, libs, cacheRoot = f.at('cache')) {
  const sketchDir = f.at(name, 'sketch'); const buildDir = f.at(name, 'build');
  await fs.mkdir(sketchDir, { recursive: true }); await fs.mkdir(buildDir, { recursive: true });
  await fs.writeFile(path.join(sketchDir, 'main.cpp'), source);
  const props = f.props.clone(); props.set('build.path', buildDir);
  return () => discoverLibraries({ props, sources: [path.join(sketchDir, 'main.cpp')], baseIncludes: [f.at('core')],
    resolver: { resolve: (h) => libs[h.replace(/\.h$/, '')] ?? null }, buildDir, log: { verbose() {}, step() {} }, jobs: 2,
    keyer: commandKeyer({ identity: 'test-platform@1', buildDir, sketchDir, sketchForms: [sketchDir], immutableRoots: [f.at('core')] }), cacheRoot });
}

const runsOf = async (f, file) => (await fs.readFile(f.at('calls'), 'utf8').catch(() => '')).split('\n').filter((l) => l.split(' ')[0] === file).length;

test('a library source is not preprocessed again by a project that also imports an unrelated library', async (t) => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  await fs.writeFile(f.at('libs/Wire', 'Wire.cpp'), '#include <Wire.h>\n');
  const libs = { Wire: f.libs.Wire, Extra: await addLib(f, 'Extra') };
  await settle();
  const a = await libProject(f, 'a', '#include <Arduino.h>\n#include <Wire.h>\n', libs);
  const b = await libProject(f, 'b', '#include <Arduino.h>\n#include <Extra.h>\n#include <Wire.h>\n', libs);
  await settle();
  assert.deepEqual((await a()).libraries.map((l) => l.name), ['Wire']);
  const before = await runsOf(f, 'Wire.cpp');
  assert.ok(before > 0);
  assert.deepEqual((await b()).libraries.map((l) => l.name), ['Extra', 'Wire']);
  assert.equal(await runsOf(f, 'Wire.cpp'), before, 'Extra has none of the names Wire.cpp looks up: the conclusion is reused');
});

test('a library imported first that provides a header a library source looks for changes the shared conclusion', async (t) => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  await fs.writeFile(f.at('libs/Wire', 'Wire.cpp'), '#include <Wire.h>\n#include <Helper.h>\n');
  const combo = await addLib(f, 'Combo');
  await fs.writeFile(path.join(combo.dir, 'Helper.h'), '');
  const libs = { Wire: f.libs.Wire, Helper: await addLib(f, 'Helper'), Combo: combo };
  await settle();
  const a = await libProject(f, 'a', '#include <Arduino.h>\n#include <Wire.h>\n', libs);
  assert.deepEqual((await a()).libraries.map((l) => l.name), ['Wire', 'Helper'], 'Wire.cpp misses Helper.h');
  const source = '#include <Arduino.h>\n#include <Combo.h>\n#include <Wire.h>\n';
  const b = await libProject(f, 'b', source, libs);
  const fresh = await libProject(f, 'fresh', source, libs, f.at('cache-fresh'));
  await settle();
  const expected = (await fresh()).libraries.map((l) => l.name);
  assert.deepEqual(expected, ['Combo', 'Wire'], 'with Combo imported first, Helper.h is found and Helper is not imported');
  assert.deepEqual((await b()).libraries.map((l) => l.name), expected, 'the conclusion recorded in project a (Helper.h missing) is not reused');
});

/* ------------------------------------------------------------------ *
 *  推测链由编译器的 -H 打开顺序给出：死分支里的 #include 不再让推测的 include 集走错；
 *  __has_include、宏算出的 #include、同名头文件遮蔽时结论与串行算法逐项相同。
 * ------------------------------------------------------------------ */
const callLines = async (f) => (await fs.readFile(f.at('calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => {
  const [file, dirs = ''] = l.split(' ');
  return { file, dirs: dirs.split(',').filter(Boolean) };
});

async function chainProject(f, source, bodies) {
  const libs = {};
  for (const [name, body] of Object.entries(bodies)) libs[name] = await addLib(f, name, body);
  return { libs, run: async () => (await (await libProject(f, 'p', source, libs))()).libraries.map((l) => l.name) };
}

test('an #include in a dead branch of a library header does not send the speculative chain down a wrong include set', async (t) => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const p = await chainProject(f, '#include <Arduino.h>\n#include <A.h>\n#include <B.h>\n', { A: '#if 0\n#include <Dead.h>\n#endif\n', Dead: '', B: '' });
  await settle();
  assert.deepEqual(await p.run(), ['A', 'B']);
  const sketch = (await callLines(f)).filter((c) => c.file === 'main.cpp');
  /* 带 Dead 目录的只有那一次排序用的预处理（它带全部候选库）；推测的各步都不带 */
  assert.equal(sketch.filter((c) => c.dirs.includes('Dead')).length, 1, JSON.stringify(sketch));
  assert.ok(sketch.length <= 4, `three serial steps plus one ordering trace: ${JSON.stringify(sketch)}`);
});

test('the compiler-ordered chain gives the serial result with __has_include, a computed #include and shadowing headers', async (t) => {
  const cases = [
    /* __has_include(<Opt.h>) 在全部候选库都在时为真，串行算法里 Opt 从未导入：仍为假 */
    { source: '#include <Arduino.h>\n#include <A.h>\n', bodies: { A: '#if __has_include(<Opt.h>)\n#include <Opt.h>\n#endif\n#include <B.h>\n', Opt: '', B: '' }, expected: ['A', 'B'] },
    /* 宏算出的名字：静态扫描看不见 C，编译器报缺失后补上 */
    { source: '#include <Arduino.h>\n#include <A.h>\n', bodies: { A: '#define CFG <C.h>\n#include CFG\n#include <B.h>\n', C: '', B: '' }, expected: ['A', 'C', 'B'] },
    /* Q 里也有 Common.h：先导入 Q 时 P.h 的 Common.h 找到的是 Q 的，Common 不导入 */
    { source: '#include <Arduino.h>\n#include <Q.h>\n#include <P.h>\n', bodies: { Q: '', P: '#include <Common.h>\n', Common: '' }, extra: { Q: 'Common.h' }, expected: ['Q', 'P'] },
    { source: '#include <Arduino.h>\n#include <P.h>\n#include <Q.h>\n', bodies: { Q: '', P: '#include <Common.h>\n', Common: '' }, extra: { Q: 'Common.h' }, expected: ['P', 'Common', 'Q'] },
  ];
  for (const [i, c] of cases.entries()) {
    const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
    const p = await chainProject(f, c.source, c.bodies);
    for (const [lib, file] of Object.entries(c.extra ?? {})) await fs.writeFile(path.join(p.libs[lib].dir, file), '');
    await settle();
    assert.deepEqual(await p.run(), c.expected, `case ${i}`);
  }
});

test('a shared discovery hit marks its key directory as recently used', async (t) => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const a = await libProject(f, 'a', '#include <Arduino.h>\n#include <Wire.h>\n', f.libs);
  const b = await libProject(f, 'b', '#include <Arduino.h>\n#include <Wire.h>\n', f.libs);
  await settle();
  await a();
  const keys = [];
  for (const shard of await fs.readdir(f.at('cache'))) for (const k of await fs.readdir(f.at('cache', shard))) keys.push(f.at('cache', shard, k));
  const old = new Date(Date.now() - 24 * 3600 * 1000);
  for (const k of keys) await fs.utimes(k, old, old);
  const before = (await fs.readFile(f.at('calls'), 'utf8')).split('\n').filter(Boolean).length;
  await b();
  assert.equal((await fs.readFile(f.at('calls'), 'utf8')).split('\n').filter(Boolean).length, before, 'served from the shared cache');
  const fresh = await Promise.all(keys.map(async (k) => (await fs.stat(k)).mtimeMs > Date.now() - 60 * 1000));
  assert.ok(fresh.some(Boolean), 'the key directories it read are marked as used');
});
