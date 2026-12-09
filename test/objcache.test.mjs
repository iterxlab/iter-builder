/**
 * [INPUT]: 依赖 build/objcache 的 createObjectCache/scanContext，build/compile 的 compileUnits，arduino/properties 的 PropertyMap/splitQuoted；
 *          假编译器（现场生成的 node 脚本：按 -I 解析 #include，产物 = 源与头文件内容 + 选项，-g 时嵌入源路径与 cwd，写 gcc 风格 .d）。
 * [OUTPUT]: 全局目标文件缓存的回归：键对命令、@参数文件、工具链身份、环境变量敏感，对构建目录 / sketch 目录路径不敏感；
 *          依赖（库头文件、依赖库头文件、sketch 头文件）内容变化不命中；可变 include 目录新增同名文件不命中；
 *          目标文件嵌入了构建目录时只在同一构建目录上下文命中；非 ASCII 路径按 UTF-8 / GBK / ? 找到才算嵌入，相对写法连带 cwd；
 *          中文构建目录作 cwd 时映射 cwd 后设备版、仿真版、另一项目共用且逐字节相同（假编译器 -gcp 按 GBK 写 cwd）；构建中被改动的依赖不入缓存；
 *          compileUnits 跨构建目录复用（restored）且产物逐字节相同；并发构建同一单元不失败。
 *          发布完整性：写到一半被杀的发布者留下的暂存（清单与半截目标文件自洽也一样）不被当成条目；两个进程同时编译、同时发布同一条目，最终一个完整条目、没有暂存残留，第三个进程复制到相同字节。
 * [POS]: test 的离线单元测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createObjectCache, DEP_SETTLE_MS, scanContext } from '../src/build/objcache.mjs';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { compileUnits, parseDepfile, unitCommand } from '../src/build/compile.mjs';
import { PropertyMap, splitQuoted } from '../src/arduino/properties.mjs';
import { trimCaches, USE_GRACE_MS } from '../src/store/gc.mjs';

const FAKECC = `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const inc = []; let src = null; let out = null; let debug = false; let codepage = false; const opts = []; const maps = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('-I')) inc.push(a.slice(2));
  else if (a === '-o') out = args[++i];
  else if (a === '-g') debug = true;
  else if (a === '-gcp') { debug = true; codepage = true; }
  else if (a.startsWith('-fdebug-prefix-map=')) maps.push(a.slice(19).split(/=(?=[^=]*$)/));
  else if (a.startsWith('@')) opts.push(fs.readFileSync(a.slice(1), 'utf8'));
  else if (a.startsWith('-')) opts.push(a);
  else src = a;
}
const deps = []; const parts = [];
const visit = (file) => {
  deps.push(file);
  const text = fs.readFileSync(file, 'utf8');
  parts.push(text);
  const find = (name) => [path.dirname(file), ...inc].map((d) => path.join(d, name)).find((p) => fs.existsSync(p));
  /* #if __has_include("x")：结果写进产物（像真编译器那样改变代码），x 不会被打开 */
  for (const m of text.matchAll(/__has_include\\("([^"]+)"\\)/g)) parts.push('has ' + m[1] + '=' + Boolean(find(m[1])));
  for (const m of text.matchAll(/#include "([^"]+)"/g)) {
    const hit = find(m[1]);
    if (!hit) { process.stderr.write('missing ' + m[1]); process.exit(1); }
    visit(hit);
  }
};
visit(src);
/* -gcp：像 Windows 上的 MinGW GCC 那样把 cwd 按 ANSI 代码页（GBK）写入；-fdebug-prefix-map 只改写其中的 cwd（不进选项记录） */
let cwd = process.cwd();
for (const [from, to] of maps) if (cwd.toLowerCase().startsWith(from.toLowerCase())) cwd = to + cwd.slice(from.length);
const gbk = new Map();
if (codepage) {
  const d = new TextDecoder('gbk');
  for (let l = 0x81; l < 0xff; l++) for (let t = 0x40; t < 0xff; t++) { const c = d.decode(Buffer.from([l, t])); if (c.length === 1 && !gbk.has(c)) gbk.set(c, Buffer.from([l, t])); }
}
const enc = (text) => Buffer.concat([...text].map((c) => (codepage && c.charCodeAt(0) > 127 ? gbk.get(c) : Buffer.from(c))));
const debugInfo = debug ? Buffer.concat([Buffer.from('\\nSRC=' + src + '\\nCWD='), enc(cwd)]) : Buffer.alloc(0);
fs.writeFileSync(out, Buffer.concat([Buffer.from([opts.join(' '), ...parts].join('\\n')), debugInfo]));
fs.writeFileSync(out.replace(/\\.o$/, '.d'), out.replace(/ /g, '\\\\ ') + ': ' + deps.map((d) => d.replace(/ /g, '\\\\ ')).join(' \\\\\\n ') + '\\n');
`;

async function tmp(prefix) { return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `iterb-objc-${prefix}-`))); }

/* 一套“世界”：缓存根、平台目录（不可变）、库目录、sketch 目录 */
async function world() {
  const root = await tmp('w');
  const w = {
    root, cache: path.join(root, 'cache'), platform: path.join(root, 'platform'), lib: path.join(root, 'libs', 'LibA'), dep: path.join(root, 'libs', 'LibB'),
    fakecc: path.join(root, 'tools', 'fakecc.mjs'),
  };
  await fs.mkdir(path.join(w.platform, 'core'), { recursive: true });
  await fs.mkdir(path.join(w.lib, 'src'), { recursive: true });
  await fs.mkdir(path.join(w.dep, 'src'), { recursive: true });
  await fs.mkdir(path.dirname(w.fakecc), { recursive: true });
  await fs.writeFile(w.fakecc, FAKECC);
  await fs.writeFile(path.join(w.platform, 'core', 'Arduino.h'), '// core v1\n');
  await fs.writeFile(path.join(w.lib, 'src', 'LibA.h'), '#include "LibB.h"\n// LibA 1.0\n');
  await fs.writeFile(path.join(w.lib, 'src', 'LibA.cpp'), '#include "Arduino.h"\n#include "LibA.h"\nint a;\n');
  await fs.writeFile(path.join(w.dep, 'src', 'LibB.h'), '// LibB 1.0\n');
  await settle();
  return w;
}

async function sketch(w, name = 'proj', header = null) {
  const dir = path.join(await tmp('sk'), name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${name}.ino`), 'void setup(){}\n');
  if (header) await fs.writeFile(path.join(dir, 'config.h'), header);
  await settle();
  return dir;
}

/* 依赖的 mtime/ctime 要早于缓存实例创建 DEP_SETTLE_MS 才入缓存（ctime 无法回拨）：夹具写完等过这段时间 */
const settle = () => new Promise((r) => setTimeout(r, DEP_SETTLE_MS + 100));

function props(w, buildDir, sketchDir, flags = '') {
  return new PropertyMap([
    ['build.path', buildDir], ['build.source.path', sketchDir],
    ['recipe.cpp.o.pattern', `"${process.execPath}" "${w.fakecc}" ${flags} "-I${w.platform}/core" "-I${sketchDir}" {includes} "{source_file}" -o "{object_file}"`],
  ]);
}

function cacheFor(w, buildDir, sketchDir, extra = {}) {
  return createObjectCache({ root: w.cache, identity: 'pkg:arch@1.0', buildDir, sketchDir, sketchForms: [sketchDir], immutableRoots: [w.platform, path.dirname(process.execPath)], ...extra });
}

function libUnit(w, buildDir) {
  return { source: path.join(w.lib, 'src', 'LibA.cpp'), includes: [path.join(w.lib, 'src'), path.join(w.dep, 'src')], object: path.join(buildDir, 'libraries', 'LibA', 'LibA.cpp.o') };
}

async function compile(w, buildDir, sketchDir, { flags = '', unit = libUnit(w, buildDir), env } = {}) {
  await fs.mkdir(buildDir, { recursive: true });
  return compileUnits([unit], props(w, buildDir, sketchDir, flags), { jobs: 2, cache: cacheFor(w, buildDir, sketchDir, env ? { env } : {}) });
}

const cmdOf = (line) => ({ key: 'recipe.cpp.o.pattern', line, argv: splitQuoted(line) });

test('the key ignores the build directory and the sketch directory, but not the command', async () => {
  const w = await world();
  const s1 = await sketch(w); const s2 = await sketch(w);
  const line = (b, s, x = '') => `"${process.execPath}" -c ${x} "-I${s}" "${w.lib}/src/LibA.cpp" -o "${b}/libraries/LibA/LibA.cpp.o"`;
  const k1 = await cacheFor(w, '/b1', s1).key(cmdOf(line('/b1', s1)), `${w.lib}/src/LibA.cpp`);
  const k2 = await cacheFor(w, '/x/b2', s2).key(cmdOf(line('/x/b2', s2)), `${w.lib}/src/LibA.cpp`);
  assert.equal(k1, k2);
  const k3 = await cacheFor(w, '/b1', s1).key(cmdOf(line('/b1', s1, '-DX=1')), `${w.lib}/src/LibA.cpp`);
  assert.notEqual(k1, k3, 'a different define is a different unit');
  const transformed = cmdOf(line('/b1', s1));
  transformed.argv.push('-P');
  assert.notEqual(k1, await cacheFor(w, '/b1', s1).key(transformed, `${w.lib}/src/LibA.cpp`),
    'post-recipe argv changes invalidate the key even when the original log line is unchanged');
});

test('the key follows @option file contents, toolchain identity and GCC environment variables', async () => {
  const w = await world();
  const s = await sketch(w);
  const opt = path.join(w.root, 'opts');
  await fs.writeFile(opt, '-DONE');
  const line = `"${process.execPath}" -c "@${opt}" "${w.lib}/src/LibA.cpp" -o "/b/x.o"`;
  const key = (extra = {}) => cacheFor(w, '/b', s, extra).key(cmdOf(line), `${w.lib}/src/LibA.cpp`);
  const base = await key();
  assert.notEqual(await key({ identity: 'pkg:arch@1.1' }), base, 'platform / tool versions');
  assert.notEqual(await key({ env: { CPATH: '/somewhere' } }), base, 'CPATH changes include search');
  await fs.writeFile(opt, '-DTWO');
  assert.notEqual(await key(), base, '@file contents');
});

test('a new file in a mutable include directory changes the key (it could shadow a header)', async () => {
  const w = await world();
  const s = await sketch(w);
  const line = `"${process.execPath}" -c "-I${w.dep}/src" "-I${s}" "${w.lib}/src/LibA.cpp" -o "/b/x.o"`;
  const before = await cacheFor(w, '/b', s).key(cmdOf(line), `${w.lib}/src/LibA.cpp`);
  await fs.writeFile(path.join(s, 'LibB.h'), '// shadow\n');
  assert.notEqual(await cacheFor(w, '/b', s).key(cmdOf(line), `${w.lib}/src/LibA.cpp`), before);
  /* 平台目录（不可变，由版本身份核对）里的文件清单不入键 */
  const plat = `"${process.execPath}" -c "-I${w.platform}/core" "${w.platform}/core/x.cpp" -o "/b/x.o"`;
  const k1 = await cacheFor(w, '/b', s).key(cmdOf(plat), `${w.platform}/core/x.cpp`);
  await fs.writeFile(path.join(w.platform, 'core', 'extra.h'), '');
  assert.equal(await cacheFor(w, '/b', s).key(cmdOf(plat), `${w.platform}/core/x.cpp`), k1);
});

test('compileUnits: another build directory and another project reuse the library object byte for byte', async () => {
  const w = await world();
  const s1 = await sketch(w, 'one'); const s2 = await sketch(w, 'two');
  const b1 = path.join(w.root, 'b1'); const b2 = path.join(w.root, 'b2');
  const r1 = await compile(w, b1, s1);
  assert.deepEqual([r1.compiled, r1.restored], [1, 0]);
  const r2 = await compile(w, b2, s2);
  assert.deepEqual([r2.compiled, r2.restored], [0, 1]);
  const o1 = await fs.readFile(libUnit(w, b1).object); const o2 = await fs.readFile(libUnit(w, b2).object);
  assert.ok(o1.equals(o2));
  /* 复制回来的单元在本构建目录里是最新的：再编一次不编译也不查缓存 */
  const r3 = await compile(w, b2, s2);
  assert.deepEqual([r3.compiled, r3.restored], [0, 0]);
});

test('a changed dependency (library header, dependency library header, sketch header) is a miss', async () => {
  const w = await world();
  const s = await sketch(w, 'p', '#define CFG 1\n');
  await fs.writeFile(path.join(w.lib, 'src', 'LibA.cpp'), '#include "Arduino.h"\n#include "LibA.h"\n#include "config.h"\nint a;\n');
  await settle();
  let n = 0;
  const fresh = () => path.join(w.root, `b${n++}`);
  assert.equal((await compile(w, fresh(), s)).compiled, 1);
  assert.equal((await compile(w, fresh(), s)).restored, 1, 'unchanged inputs hit');
  const edit = async (file, text) => { await fs.writeFile(file, text); await settle(); };
  await edit(path.join(w.dep, 'src', 'LibB.h'), '// LibB 2.0\n');
  assert.equal((await compile(w, fresh(), s)).compiled, 1, 'the library it includes was upgraded');
  await edit(path.join(w.lib, 'src', 'LibA.h'), '#include "LibB.h"\n// LibA 1.1\n');
  assert.equal((await compile(w, fresh(), s)).compiled, 1, 'its own header changed');
  await edit(path.join(s, 'config.h'), '#define CFG 2\n');
  assert.equal((await compile(w, fresh(), s)).compiled, 1, 'the sketch header it includes changed');
  const s2 = await sketch(w, 'q', '#define CFG 2\n');
  assert.equal((await compile(w, fresh(), s2)).restored, 1, 'another project with the same header content hits');
});

test('an object that embeds the build directory is only reused in the same build directory', async () => {
  const w = await world();
  const s = await sketch(w);
  const b1 = path.join(w.root, 'b1'); const b2 = path.join(w.root, 'b2');
  const staged = (b) => ({ source: path.join(b, 'sketch', 'proj.ino.cpp'), includes: [], object: path.join(b, 'sketch', 'proj.ino.cpp.o') });
  for (const b of [b1, b2]) {
    await fs.mkdir(path.join(b, 'sketch'), { recursive: true });
    await fs.writeFile(staged(b).source, 'int main;\n');
  }
  await settle();
  assert.equal((await compile(w, b1, s, { flags: '-g', unit: staged(b1) })).compiled, 1);
  assert.equal((await compile(w, b2, s, { flags: '-g', unit: staged(b2) })).compiled, 1, 'b1 path is inside the object: not reused for b2');
  await fs.rm(staged(b1).object);
  assert.equal((await compile(w, b1, s, { flags: '-g', unit: staged(b1) })).restored, 1, 'same build directory and cwd: reused');
});

test('scanContext: ASCII paths are found regardless of separators and case', () => {
  const bytes = Buffer.from('xx\0C:/Users/Me/Build/sketch/a.cpp\0D:\\Work\0', 'latin1');
  assert.deepEqual(scanContext(bytes, { build: ['c:\\users\\me\\build'], sketch: ['/elsewhere'], cwd: ['D:/work'] }), { build: 'c:\\users\\me\\build', cwd: 'D:/work' });
  /* 覆盖全部 SIMD 锚点分级（多字节精确段 / 单精确字节+邻字节 / 全字母斜杠 / 单字节 / 起止边界与近似误匹配） */
  assert.deepEqual(scanContext(Buffer.from('123456/build', 'latin1'), { build: ['123456\\BUILD'] }), { build: '123456\\BUILD' }, 'Tier 1 exact multi-byte at start');
  assert.deepEqual(scanContext(Buffer.from('xx/abc/def/ghi', 'latin1'), { build: ['\\ABC\\DEF\\GHI'] }), { build: '\\ABC\\DEF\\GHI' }, 'Tier 3 letter/slash at end');
  assert.deepEqual(scanContext(Buffer.from('xx/abc/def/ghj', 'latin1'), { build: ['\\ABC\\DEF\\GHI'] }), {}, 'Tier 3 near-miss does not match');
  assert.deepEqual(scanContext(Buffer.from('Z', 'latin1'), { build: ['z'] }), { build: 'z' }, '1-byte case-insensitive match');
  assert.deepEqual(scanContext(Buffer.from(':', 'latin1'), { build: [':'] }), { build: ':' }, '1-byte exact match');
  assert.deepEqual(scanContext(Buffer.from('C:/a', 'latin1'), { build: ['c:\\a'] }), { build: 'c:\\a' }, 'Tier 2 exact-byte + slash at boundary');
});

test('scanContext: a non-ASCII path is found in UTF-8, in the ANSI code page (GBK) and as ?, and only then counts as embedded', () => {
  const dir = 'D:\\Documents\\我的工作目录\\output\\b';
  const ctx = { build: [dir] };
  const obj = (...parts) => Buffer.concat([Buffer.from('\0\x7fELF?junk\0'), ...parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p)), Buffer.from('\0tail')]);
  assert.deepEqual(scanContext(obj(Buffer.from('d:/documents/我的工作目录/output/b/x.cpp')), ctx), { build: dir }, 'UTF-8 (#line, __FILE__)');
  const gbk = Buffer.from('ced2b5c4b9a4d7f7c4bfc2bc', 'hex'); // 我的工作目录 in code page 936 (MinGW getcwd / argv)
  assert.deepEqual(scanContext(obj('D:\\Documents\\', gbk, '\\output\\b'), ctx), { build: dir }, 'GBK (DW_AT_comp_dir)');
  assert.deepEqual(scanContext(obj('D:\\Documents\\??????\\output\\b'), ctx), { build: dir }, 'characters outside the code page become ?');
  /* GBK trail bytes can be \ or ASCII letters: 乗 = 81 5C */
  assert.deepEqual(scanContext(obj('C:\\', Buffer.from('815c', 'hex'), '\\b'), { build: ['C:\\乗\\b'] }), { build: 'C:\\乗\\b' });
  assert.deepEqual(scanContext(obj('D:\\Documents\\', gbk, '\\output\\other'), ctx), {}, 'another directory is not this one');
  assert.deepEqual(scanContext(obj('D:\\Documents\\x\\output\\b'), ctx), {}, 'six characters are at least six bytes');
  assert.deepEqual(scanContext(obj('nothing to see'), { build: [dir], sketch: ['E:\\项目\\src'] }), {}, 'absent in every encoding: not embedded');
});

test('scanContext: a cwd-relative form also pins the cwd; unreadable (compressed) debug sections pin everything', () => {
  const ctx = { build: ['D:\\b'], sketch: ['D:\\proj\\src', '..\\..\\proj\\src'], cwd: ['D:\\b'] };
  assert.deepEqual(scanContext(Buffer.from('\0../../proj/src/config.h\0'), ctx), { sketch: 'D:\\proj\\src', cwd: 'D:\\b' });
  /* 真实工具链：#line 带绝对 sketch 路径，调试信息的头文件目录表里是相对 -I——找到绝对写法后仍要查相对写法 */
  assert.deepEqual(scanContext(Buffer.from('\0D:\\proj\\src\\a.ino\0..\\..\\proj\\src\\libraries\\L\0'), ctx), { sketch: 'D:\\proj\\src', cwd: 'D:\\b' });
  /* ELF32 LE with one section flagged SHF_COMPRESSED */
  const elf = Buffer.alloc(52 + 40);
  elf.writeUInt32BE(0x7f454c46, 0); elf[4] = 1; elf[5] = 1;
  elf.writeUInt32LE(52, 0x20); elf.writeUInt16LE(40, 0x2e); elf.writeUInt16LE(1, 0x30);
  assert.deepEqual(scanContext(elf, ctx), {}, 'plain sections: nothing found');
  elf.writeUInt32LE(0x800, 52 + 8);
  assert.deepEqual(scanContext(elf, ctx), { build: 'D:\\b', sketch: 'D:\\proj\\src', cwd: 'D:\\b' });
});

/* Windows 中文构建目录的形态：cwd = 构建目录，源与输出相对 cwd，GCC 按 ANSI 代码页把 cwd 写进调试信息 */
async function cwdBuild(w, s, buildDir, { mapCwd }) {
  const unit = libUnit(w, buildDir);
  const map = mapCwd ? ` "-fdebug-prefix-map=${buildDir}=."` : '';
  const line = `"${process.execPath}" "${w.fakecc}" -gcp "-I${w.platform}/core" "-I${w.lib}/src" "-I${w.dep}/src" "${unit.source}" -o "libraries/LibA/LibA.cpp.o"${map}`;
  const cmd = { ...cmdOf(line), cwd: buildDir };
  await fs.mkdir(path.dirname(unit.object), { recursive: true });
  const cache = cacheFor(w, buildDir, s);
  if (await cache.lookup(cmd, unit)) return { restored: true, object: await fs.readFile(unit.object) };
  const r = spawnSync(cmd.argv[0], cmd.argv.slice(1), { cwd: buildDir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const dep = await fs.readFile(unit.object.replace(/\.o$/, '.d'), 'utf8');
  assert.equal(await cache.store(cmd, unit, parseDepfile(dep)), true);
  return { restored: false, object: await fs.readFile(unit.object) };
}

test('a Chinese build directory as cwd: the object embeds it (GBK) and is not shared; with the cwd mapped it is shared byte for byte', async () => {
  const w = await world();
  const s = await sketch(w);
  const device = path.join(w.root, '我的工作目录', '项目甲', 'iterb', 'build', 'esp32');
  const sim = path.join(w.root, '我的工作目录', '项目甲', 'iterb-sim', 'build');
  const other = path.join(w.root, '我的工作目录', '项目乙', 'iterb', 'build', 'esp32');
  /* 未映射：真嵌入了构建目录 → 设备版与仿真版各编一次 */
  assert.equal((await cwdBuild(w, s, device, { mapCwd: false })).restored, false);
  const raw = await cwdBuild(w, s, sim, { mapCwd: false });
  assert.equal(raw.restored, false, 'the device object carries the device build directory: not reused for the simulation build');
  /* 映射成 . ：目标文件与构建目录无关 → 仿真版、另一个项目都直接复用，且与现编逐字节相同 */
  const first = await cwdBuild(w, s, path.join(device, '..', 'esp32-mapped'), { mapCwd: true });
  assert.equal(first.restored, false);
  const shared = await cwdBuild(w, s, path.join(sim, '..', 'build-mapped'), { mapCwd: true });
  assert.equal(shared.restored, true, 'device → simulation reuses the library object');
  assert.equal((await cwdBuild(w, s, path.join(other, '..', 'esp32-mapped'), { mapCwd: true })).restored, true, 'another project reuses it too');
  assert.ok(shared.object.equals(first.object));
  const fresh = path.join(w.root, 'fresh-cache');
  const recompiled = await cwdBuild({ ...w, cache: fresh }, s, path.join(sim, '..', 'build-mapped2'), { mapCwd: true });
  assert.equal(recompiled.restored, false);
  assert.ok(recompiled.object.equals(shared.object), 'the restored object is what a fresh compile produces');
});

test('the cwd mapping option is normalised in the key like any other build-directory path', async () => {
  const w = await world();
  const s = await sketch(w);
  const line = (b) => `"${process.execPath}" -c "${w.lib}/src/LibA.cpp" -o "libraries/x.o" "-fdebug-prefix-map=${b}=."`;
  const key = (b) => cacheFor(w, b, s).key({ ...cmdOf(line(b)), cwd: b }, `${w.lib}/src/LibA.cpp`);
  assert.equal(await key(path.join(w.root, '甲', 'build')), await key(path.join(w.root, '乙', 'sim', 'build')));
});

test('unitCommand maps a Chinese build cwd for GCC-family compilers only (Windows)', { skip: process.platform !== 'win32' && 'buildRecipeContext only relocates the cwd on Windows' }, () => {
  const buildDir = path.join(os.tmpdir(), '我的工作目录', 'build');
  const p = (cc) => new PropertyMap([['build.path', buildDir], ['recipe.cpp.o.pattern', `"${cc}" -c "{source_file}" -o "{object_file}"`]]);
  const unit = { source: 'C:/lib/x.cpp', includes: [], object: path.join(buildDir, 'libraries', 'x.cpp.o') };
  const gcc = unitCommand(p('C:/tools/bin/riscv32-esp-elf-g++'), unit);
  assert.equal(gcc.cwd, buildDir);
  assert.equal(gcc.argv.at(-1), `-fdebug-prefix-map=${buildDir}=.`);
  assert.ok(gcc.line.endsWith(`"-fdebug-prefix-map=${buildDir}=."`));
  const sdcc = unitCommand(p('C:/tools/bin/sdcc'), unit);
  assert.ok(!sdcc.argv.some((a) => a.startsWith('-fdebug-prefix-map')), 'SDCC does not take GCC options');
  // This is a recipe-only ASCII fixture, independent of a possibly Unicode TEMP.
  const ascii = unitCommand(new PropertyMap([['build.path', 'C:/iterb-ascii-build'], ['recipe.cpp.o.pattern', '"avr-gcc" -c "{source_file}" -o "{object_file}"']]), unit);
  assert.ok(!ascii.argv.some((a) => a.startsWith('-fdebug-prefix-map')), 'ASCII build directories are not relocated: objects unchanged');
});

test('a dependency modified during the build is not stored', async () => {
  const w = await world();
  const s = await sketch(w);
  await fs.writeFile(path.join(w.dep, 'src', 'LibB.h'), '// edited just now\n'); // 不等 = 在缓存实例创建前一刻被改
  const r1 = await compile(w, path.join(w.root, 'b1'), s);
  assert.equal(r1.compiled, 1);
  assert.equal((await compile(w, path.join(w.root, 'b2'), s)).compiled, 1, 'nothing was stored for the unsettled dependency');
});

test('parallel builds of the same unit in different build directories all succeed and share one entry', async () => {
  const w = await world();
  const s = await sketch(w);
  const dirs = Array.from({ length: 6 }, (_, i) => path.join(w.root, `p${i}`));
  const results = await Promise.all(dirs.map((b) => compile(w, b, s)));
  assert.equal(results.reduce((n, r) => n + r.compiled + r.restored + r.shared, 0), 6);
  const objects = await Promise.all(dirs.map((b) => fs.readFile(libUnit(w, b).object)));
  assert.ok(objects.every((o) => o.equals(objects[0])));
  const keys = await fs.readdir(w.cache, { recursive: true });
  assert.equal(keys.filter((k) => k.endsWith('manifest.json')).length, 1, 'concurrent writers publish one entry');
  assert.equal(keys.filter((k) => /\.tmp-/.test(k)).length, 0, 'no staging leftovers');
  /* 之后再来一批并行构建：全部从缓存复制 */
  const again = await Promise.all(dirs.map((b, i) => compile(w, `${b}-again${i}`, s)));
  assert.ok(again.every((r) => r.restored === 1 && r.compiled === 0));
});

/* ------------------------------------------------------------------ *
 *  可变 include 目录列表（{includes}：本项目导入的全部库目录）不进键：别的项目多导入了不相干的库照样命中；
 *  多出的目录改变了某个查找（遮蔽同名头文件、让 __has_include 变真）或查找名要靠宏算出时不命中。
 * ------------------------------------------------------------------ */
async function addLib(w, name, files) {
  const dir = path.join(w.root, 'libs', name, 'src');
  await fs.mkdir(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(dir, f), text);
  await settle();
  return dir;
}

/* 同一个 LibA.cpp 单元，按给定的 include 目录列表编译（cache: false = 不用缓存的参照编译） */
async function compileWith(w, buildDir, sketchDir, includes, { cache = true } = {}) {
  await fs.mkdir(buildDir, { recursive: true });
  const unit = { ...libUnit(w, buildDir), includes };
  const r = await compileUnits([unit], props(w, buildDir, sketchDir), { jobs: 2, ...(cache ? { cache: cacheFor(w, buildDir, sketchDir) } : {}) });
  return { ...r, object: await fs.readFile(unit.object) };
}

/* 参照：不用缓存时编出的字节（假编译器的产物含选项与源文件内容，不含构建目录） */
let refs = 0;
async function reference(w, sketchDir, includes) {
  return (await compileWith(w, path.join(w.root, `ref-${refs++}`), sketchDir, includes, { cache: false })).object;
}

test('another project that imports more, unrelated libraries reuses the library object byte for byte', async () => {
  const w = await world();
  const extra = await addLib(w, 'LibC', { 'LibC.h': '// LibC\n' });
  const a = await sketch(w, 'clock'); const b = await sketch(w, 'snake');
  const base = [path.join(w.lib, 'src'), path.join(w.dep, 'src')];
  const first = await compileWith(w, path.join(w.root, 'a'), a, base);
  assert.deepEqual([first.compiled, first.restored], [1, 0]);
  const more = [path.join(w.lib, 'src'), extra, path.join(w.dep, 'src')];
  const second = await compileWith(w, path.join(w.root, 'b'), b, more);
  assert.deepEqual([second.compiled, second.restored], [0, 1], 'LibC has none of the names LibA.cpp looks up');
  assert.ok(second.object.equals(await reference(w, b, more)), 'the restored object is what compiling with this include list produces');
});

test('a library that shadows a looked-up header is a miss, before or after the original directory', async () => {
  const w = await world();
  const s = await sketch(w);
  const base = [path.join(w.lib, 'src'), path.join(w.dep, 'src')];
  await compileWith(w, path.join(w.root, 'a'), s, base);
  const shadow = await addLib(w, 'Shadow', { 'LibB.h': '// a different LibB.h\n' });
  const before = [path.join(w.lib, 'src'), shadow, path.join(w.dep, 'src')];
  const r1 = await compileWith(w, path.join(w.root, 'b'), s, before);
  assert.deepEqual([r1.compiled, r1.restored], [1, 0]);
  assert.ok(r1.object.includes('a different LibB.h'), 'the shadowing header is compiled in');
  assert.ok(r1.object.equals(await reference(w, s, before)));
  /* 排在后面：首个命中不变，但 #include_next 能看见它：查找事实不同，宁可不命中 */
  const after = [path.join(w.lib, 'src'), path.join(w.dep, 'src'), shadow];
  assert.equal((await compileWith(w, path.join(w.root, 'c'), s, after)).compiled, 1);
});

test('a library that makes a __has_include true is a miss; a computed #include only hits the same include list', async () => {
  const w = await world();
  const s = await sketch(w);
  await fs.writeFile(path.join(w.lib, 'src', 'LibA.cpp'), '#include "Arduino.h"\n#include "LibA.h"\n#if __has_include("Opt.h")\n#endif\nint a;\n');
  await settle();
  const base = [path.join(w.lib, 'src'), path.join(w.dep, 'src')];
  const first = await compileWith(w, path.join(w.root, 'a'), s, base);
  assert.ok(first.object.includes('has Opt.h=false'));
  const withOpt = [...base, await addLib(w, 'LibOpt', { 'Opt.h': '// optional\n' })];
  const r = await compileWith(w, path.join(w.root, 'b'), s, withOpt);
  assert.deepEqual([r.compiled, r.restored], [1, 0], 'Opt.h now exists: the old object (has Opt.h=false) must not be used');
  assert.ok(r.object.includes('has Opt.h=true'));

  await fs.writeFile(path.join(w.lib, 'src', 'LibA.cpp'), '#include "Arduino.h"\n#include CONFIG_H\n#include "LibA.h"\nint a;\n');
  await settle();
  await compileWith(w, path.join(w.root, 'c'), s, base);
  assert.equal((await compileWith(w, path.join(w.root, 'd'), s, base)).restored, 1, 'same include list: hit');
  const unrelated = [...base, await addLib(w, 'LibD', { 'LibD.h': '' })];
  assert.equal((await compileWith(w, path.join(w.root, 'e'), s, unrelated)).compiled, 1, 'names that need macro expansion cannot be listed: exact include list only');
});

test('a different library version (another versioned directory) is never served the old object', async () => {
  const w = await world();
  const s = await sketch(w);
  await compileWith(w, path.join(w.root, 'a'), s, [path.join(w.lib, 'src'), path.join(w.dep, 'src')]);
  const v2 = await addLib(w, path.join('LibB', '2.0.0'), { 'LibB.h': '// LibB 1.0\n' }); // 内容相同，换了版本目录
  const r = await compileWith(w, path.join(w.root, 'b'), s, [path.join(w.lib, 'src'), v2]);
  assert.deepEqual([r.compiled, r.restored], [1, 0]);
});

test('projects compiling the same unit at the same time with different include lists each get their own correct object', async () => {
  const w = await world();
  const shadow = await addLib(w, 'Shadow', { 'LibB.h': '// shadowed LibB\n' });
  const unrelated = await addLib(w, 'LibC', { 'LibC.h': '' });
  const lists = [
    [path.join(w.lib, 'src'), path.join(w.dep, 'src')],
    [path.join(w.lib, 'src'), shadow, path.join(w.dep, 'src')],
    [path.join(w.lib, 'src'), unrelated, path.join(w.dep, 'src')],
  ];
  const sketches = await Promise.all(lists.map((_, i) => sketch(w, `p${i}`)));
  const expected = await Promise.all(lists.map((inc, i) => reference(w, sketches[i], inc)));
  assert.ok(!expected[1].equals(expected[0]), 'the shadowing project really compiles differently');
  for (let round = 0; round < 2; round++) {
    const results = await Promise.all(lists.map((inc, i) => compileWith(w, path.join(w.root, `r${round}-${i}`), sketches[i], inc)));
    for (const [i, r] of results.entries()) assert.ok(r.object.equals(expected[i]), `project ${i}, round ${round}`);
    if (round === 1) assert.ok(results.every((r) => r.restored === 1), 'the second round is served from the cache');
  }
});

test('unitCommand keys on the recipe without {includes} and asks GCC for a full dependency file', () => {
  const p = (cc) => new PropertyMap([['build.path', path.join(os.tmpdir(), 'build')], ['recipe.cpp.o.pattern', `"${cc}" -MMD -c {includes} "{source_file}" -o "{object_file}"`]]);
  const unit = { source: '/lib/x.cpp', includes: ['/libs/A', '/libs/B'], object: '/b/x.cpp.o' };
  const cmd = unitCommand(p('riscv32-esp-elf-g++'), unit);
  assert.deepEqual(cmd.includeDirs, ['/libs/A', '/libs/B']);
  assert.ok(cmd.argv.includes('-I/libs/A') && !cmd.shared.argv.some((a) => a.startsWith('-I')));
  assert.ok(cmd.argv.includes('-MD') && !cmd.argv.includes('-MMD') && cmd.line.includes(' -MD '), '-MD also lists system headers');
  assert.ok(unitCommand(p('sdcc'), unit).argv.includes('-MMD'), 'non-GCC compilers keep their recipe');
});

test('a dependency file that leaves out system headers (-MMD, also inside an @option file) only hits the same include list', async () => {
  const w = await world();
  const opt = path.join(w.root, 'flags');
  await fs.writeFile(opt, '-MMD');
  await settle();
  const s = await sketch(w);
  const run = async (buildDir, includes) => {
    await fs.mkdir(buildDir, { recursive: true });
    const unit = { ...libUnit(w, buildDir), includes };
    return compileUnits([unit], props(w, buildDir, s, `"@${opt}"`), { jobs: 2, cache: cacheFor(w, buildDir, s) });
  };
  const base = [path.join(w.lib, 'src'), path.join(w.dep, 'src')];
  assert.equal((await run(path.join(w.root, 'a'), base)).compiled, 1);
  assert.equal((await run(path.join(w.root, 'b'), base)).restored, 1);
  const more = [...base, await addLib(w, 'LibC', { 'LibC.h': '' })];
  assert.equal((await run(path.join(w.root, 'c'), more)).compiled, 1, 'lookups in system headers are unknown: no reuse across include lists');
});

test('a cache hit marks the key directory as recently used (the capacity limit evicts by that time)', async () => {
  const w = await world();
  const s = await sketch(w);
  assert.equal((await compile(w, path.join(w.root, 'a'), s)).compiled, 1);
  const keys = (await fs.readdir(w.cache, { recursive: true })).filter((p) => p.endsWith('manifest.json')).map((p) => path.join(w.cache, path.dirname(path.dirname(p))));
  assert.equal(keys.length, 1);
  const old = new Date(Date.now() - 24 * 3600 * 1000);
  await fs.utimes(keys[0], old, old);
  assert.equal((await compile(w, path.join(w.root, 'b'), s)).restored, 1);
  assert.ok((await fs.stat(keys[0])).mtimeMs > Date.now() - 60 * 1000, 'used just now');
});

test('capacity eviction racing builds that read and publish the same entries never fails a build or serves a wrong object', async () => {
  const base = await world();
  const home = path.join(base.root, 'home');
  const w = { ...base, cache: path.join(home, 'cache', 'objects') };
  const ctx = { env: { ITERB_HOME: home }, cfg: { cacheLimit: 1 } };
  const s = await sketch(w);
  const expected = await reference(w, s, [path.join(w.lib, 'src'), path.join(w.dep, 'src')]);
  let racing = true;
  /* now 在宽限期之后：每个键目录都可淘汰，最大化与发布 / 读取的竞争 */
  const evictor = (async () => { while (racing) await trimCaches(ctx, { now: Date.now() + 2 * USE_GRACE_MS }); })();
  try {
    for (let round = 0; round < 3; round++) {
      const dirs = Array.from({ length: 6 }, (_, i) => path.join(w.root, `race${round}-${i}`));
      await Promise.all(dirs.map((b) => compile(w, b, s)));
      for (const b of dirs) assert.ok((await fs.readFile(libUnit(w, b).object)).equals(expected), b);
    }
  } finally { racing = false; await evictor; }
});

/* ------------------------------------------------------------------ *
 *  发布的完整性（2026-11-16：两个 test:sim 进程同时写同一构建目录，一个刚把 .o 截成 0 字节，另一个就把它读进了缓存；
 *  构建目录锁（build/index）去掉了那个外来写者，这里锁住缓存自己的两条保证）：
 *  - 写到一半被杀的发布者（rename 之前）留下的 .tmp-<pid>- 暂存不会被任何读者当成条目，哪怕里面的清单与半截目标文件自洽；
 *  - 两个进程同时编译、同时发布同一条目：最终只有一个条目，内容完整（清单哈希 = 目标文件 = 两边编出的字节），没有暂存残留。
 * ------------------------------------------------------------------ */
test('a publisher killed before its rename leaves nothing reusable, even a staging dir whose manifest matches its truncated object', async () => {
  const w = await world();
  const s = await sketch(w);
  const refDir = path.join(w.root, 'ref');
  const reference = await compileWith(w, refDir, s, libUnit(w, refDir).includes, { cache: false });
  const probeDir = path.join(w.root, 'probe');
  const cache = cacheFor(w, probeDir, s);
  const unit = libUnit(w, probeDir);
  const cmd = unitCommand(props(w, probeDir, s), unit);
  const k = await cache.key(cmd, unit.source);
  /* 被杀的写者留下的：暂存目录（点开头）、半截目标文件、按半截字节算出的清单哈希；pid 取一个已结束的进程 */
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const staging = path.join(w.cache, k.slice(0, 2), k, `.tmp-${dead}-deadbeef`);
  await fs.mkdir(staging, { recursive: true });
  const half = reference.object.subarray(0, Math.floor(reference.object.length / 2));
  await fs.writeFile(path.join(staging, 'object.o'), half);
  await fs.writeFile(path.join(staging, 'manifest.json'), JSON.stringify({ deps: [], context: {}, resolve: null, object: createHash('sha256').update(half).digest('hex') }));
  assert.equal(await cache.has(cmd, unit), false, 'the staging dir is not an entry');

  const first = await compile(w, path.join(w.root, 'b1'), s);
  assert.deepEqual([first.compiled, first.restored], [1, 0], 'nothing was restored from the half-written staging dir');
  const second = await compile(w, path.join(w.root, 'b2'), s);
  assert.deepEqual([second.compiled, second.restored], [0, 1]);
  assert.ok((await fs.readFile(libUnit(w, path.join(w.root, 'b2')).object)).equals(reference.object), 'the restored object is the complete compiler output');
});

/* 子进程：同一世界、自己的构建目录，冷缓存编译一次（进程内去重管不到别的进程） */
const PUBLISHER = (w, s, buildDir) => [
  `import { compileUnits } from ${JSON.stringify(new URL('../src/build/compile.mjs', import.meta.url).href)};`,
  `import { createObjectCache } from ${JSON.stringify(new URL('../src/build/objcache.mjs', import.meta.url).href)};`,
  `import { PropertyMap } from ${JSON.stringify(new URL('../src/arduino/properties.mjs', import.meta.url).href)};`,
  `import fs from 'node:fs/promises'; import path from 'node:path';`,
  `const w = ${JSON.stringify(w)}; const s = ${JSON.stringify(s)}; const buildDir = ${JSON.stringify(buildDir)};`,
  `await fs.mkdir(buildDir, { recursive: true });`,
  `const recipe = '"' + process.execPath + '" "' + w.gated + '" "-I' + w.platform + '/core" "-I' + s + '" {includes} "{source_file}" -o "{object_file}"';`,
  `const props = new PropertyMap([['build.path', buildDir], ['build.source.path', s], ['recipe.cpp.o.pattern', recipe]]);`,
  `const unit = { source: path.join(w.lib, 'src', 'LibA.cpp'), includes: [path.join(w.lib, 'src'), path.join(w.dep, 'src')], object: path.join(buildDir, 'libraries', 'LibA', 'LibA.cpp.o') };`,
  `const cache = createObjectCache({ root: w.cache, identity: 'pkg:arch@1.0', buildDir, sketchDir: s, sketchForms: [s], immutableRoots: [w.platform, path.dirname(process.execPath)] });`,
  `const r = await compileUnits([unit], props, { jobs: 1, cache });`,
  `console.log(JSON.stringify({ compiled: r.compiled, restored: r.restored }));`,
].join('\n');

/* 编译器外壳：报到后等放行文件，再交给假编译器——两个进程都真编译，并在同一时刻写目标文件、入缓存 */
const GATED = (w) => [
  `import fs from 'node:fs'; import { spawnSync } from 'node:child_process';`,
  `fs.writeFileSync(${JSON.stringify(path.join(w.root, 'ready-'))} + process.pid, '');`,
  `for (let i = 0; i < 400 && !fs.existsSync(${JSON.stringify(w.gate)}); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);`,
  `const r = spawnSync(process.execPath, [${JSON.stringify(w.fakecc)}, ...process.argv.slice(2)], { stdio: 'inherit' });`,
  `process.exit(r.status ?? 1);`,
].join('\n');

function runNode(script) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => resolve({ code, err, result: out.trim() ? JSON.parse(out.trim().split('\n').at(-1)) : null }));
  });
}

test('two processes compiling and publishing the same entry at the same moment end with one intact entry', async () => {
  const w = await world();
  const s = await sketch(w);
  w.gated = path.join(w.root, 'tools', 'gated.mjs');
  w.gate = path.join(w.root, 'gate');
  await fs.writeFile(w.gated, GATED(w));
  await settle();
  const scripts = [];
  for (const name of ['pa', 'pb']) {
    const script = path.join(w.root, `${name}.mjs`);
    await fs.writeFile(script, PUBLISHER(w, s, path.join(w.root, name)));
    scripts.push(script);
  }
  const both = Promise.all(scripts.map(runNode));
  const ready = async () => (await fs.readdir(w.root)).filter((n) => n.startsWith('ready-')).length;
  for (let i = 0; i < 400 && (await ready()) < 2; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(await ready(), 2, 'both processes reached the compiler');
  await fs.writeFile(w.gate, '');
  const [a, b] = await both;
  assert.deepEqual([a.code, b.code], [0, 0], `${a.err}\n${b.err}`);
  assert.deepEqual([a.result, b.result], [{ compiled: 1, restored: 0 }, { compiled: 1, restored: 0 }], 'both really compiled (in-process sharing does not reach another process)');

  const files = await fs.readdir(w.cache, { recursive: true });
  const manifests = files.filter((f) => f.endsWith('manifest.json'));
  assert.equal(manifests.length, 1, `one entry: ${JSON.stringify(files)}`);
  assert.equal(files.filter((f) => /\.tmp-/.test(f)).length, 0, 'no staging leftovers');
  const entry = path.join(w.cache, path.dirname(manifests[0]));
  const manifest = JSON.parse(await fs.readFile(path.join(entry, 'manifest.json'), 'utf8'));
  const stored = await fs.readFile(path.join(entry, 'object.o'));
  assert.equal(createHash('sha256').update(stored).digest('hex'), manifest.object, 'the manifest hash describes the stored object');
  const objA = await fs.readFile(path.join(w.root, 'pa', 'libraries', 'LibA', 'LibA.cpp.o'));
  const objB = await fs.readFile(path.join(w.root, 'pb', 'libraries', 'LibA', 'LibA.cpp.o'));
  assert.ok(stored.length > 0 && stored.equals(objA) && stored.equals(objB), 'the entry is the complete object both processes compiled');
  /* 同一配方（同一直接键）的第三个进程：从这个条目复制，字节相同 */
  const script = path.join(w.root, 'pc.mjs');
  await fs.writeFile(script, PUBLISHER(w, s, path.join(w.root, 'pc')));
  const c = await runNode(script);
  assert.deepEqual([c.code, c.result], [0, { compiled: 0, restored: 1 }], c.err);
  assert.ok((await fs.readFile(path.join(w.root, 'pc', 'libraries', 'LibA', 'LibA.cpp.o'))).equals(objA));
});
