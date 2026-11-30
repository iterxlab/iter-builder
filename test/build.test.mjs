/**
 * [INPUT]: 依赖 src/arduino/sketch.mjs、src/build/{compile,outputs,lock,discover}.mjs、src/arduino/properties.mjs。
 * [OUTPUT]: 原型生成、.ino 合并形状、depfile 解析、bootloader 合并（HEX 覆盖语义与 .bin bootloader）、发现阶段预处理命令、Windows 非 ASCII 构建目录的配方工作目录与相对路径（响应文件与 mergehex 同基准）的回归。
 *           显式库锁覆盖旧库核对时仍严格核对平台与工具。
 *           GCC 发现阶段省去注释与行标记，自定义/传统预处理配方保留原参数。
 * [POS]: test 的构建语义测试；锁住与 Arduino 构建产物逐字节一致所依赖的细节。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generatePrototypes, loadSketch, mergeSketch } from '../src/arduino/sketch.mjs';
import { PropertyMap } from '../src/arduino/properties.mjs';
import { parseDepfile, unitCommand } from '../src/build/compile.mjs';
import { buildRecipeContext, responseFileDigests } from '../src/build/recipe.mjs';
import { builtin } from '../src/native/index.mjs';
import { mergeBootloader, mergeHexFiles, parseMergehexArgs } from '../src/build/outputs.mjs';
import { checkLock, lockedVersion } from '../src/build/lock.mjs';
import { preprocCommand } from '../src/build/discover.mjs';

test('prototypes: top-level definitions, skip declared/defaults/control flow', () => {
  const code = `#include <Arduino.h>
struct P { int x; };
int helper(int a);
void setup() { if (true) { } }
int helper(int a) { return a; }
static float scale(P p, float k) { return p.x * k; }
void withDefault(int a = 3) { }
void loop() { for (;;) {} }`;
  const { prototypes, firstOffset } = generatePrototypes(code);
  assert.deepEqual(prototypes.map((p) => p.text), ['void setup();', 'static float scale(P p, float k);', 'void loop();']);
  assert.equal(prototypes[0].line, 4);
  assert.ok(firstOffset > code.indexOf('struct'));
});

test('mergeSketch: Arduino.h first, #line before each prototype, main .ino first', async () => {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-sk-')), 'Demo');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'Demo.ino'), 'void setup(){ later(); }\nvoid loop(){}\n');
  await fs.writeFile(path.join(dir, 'b.ino'), 'void later(){}\n');
  const sketch = await loadSketch(dir);
  assert.deepEqual(sketch.inoFiles, ['Demo.ino', 'b.ino']);
  const text = await mergeSketch(sketch);
  const lines = text.split('\n');
  assert.equal(lines[0], '#include <Arduino.h>');
  assert.match(lines[2], /^#line 1 ".*Demo\.ino"$/);
  assert.equal(lines[3], 'void setup();');
  assert.ok(text.indexOf('void later();') < text.indexOf('void setup(){'));
});

test('loadSketch requires the main file to match the folder', async () => {
  const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-sk-')), 'Name');
  await fs.mkdir(dir); await fs.writeFile(path.join(dir, 'other.ino'), '');
  await assert.rejects(loadSketch(dir), { code: 'SKETCH_INVALID' });
});

test('parseDepfile handles continuations, escaped spaces, drive letters', () => {
  assert.deepEqual(parseDepfile('obj.o: a.c \\\n  /x/my\\ dir/b.h c.h\n'), ['a.c', '/x/my dir/b.h', 'c.h']);
  assert.deepEqual(parseDepfile('C:\\b\\o.o: C:\\s\\a.c C:\\s\\a.h'), ['C:\\s\\a.c', 'C:\\s\\a.h']);
});

async function bootloaderFixture(bootName, bootData) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-bl-'));
  await fs.mkdir(path.join(root, 'bootloaders'));
  await fs.writeFile(path.join(root, 'bootloaders', bootName), bootData);
  await fs.writeFile(path.join(root, 'S.ino.hex'), ':0400000001020304F2\n:00000001FF\n');
  return new PropertyMap([['build.path', root], ['build.project_name', 'S.ino'], ['runtime.platform.path', root], ['bootloader.file', bootName]]);
}

test('bootloader merge: later image overrides overlap, records normalised', async () => {
  const props = await bootloaderFixture('b.hex', ':02000200AABB97\n:00000001FF\n');
  const out = await mergeBootloader(props);
  assert.equal(await fs.readFile(out, 'utf8'), ':020000040000FA\n:040000000102AABB94\n:00000001FF\n');
  assert.deepEqual([...(await fs.readFile(out.replace(/\.hex$/, '.bin')))], [1, 2, 0xaa, 0xbb]);
});

test('bootloader merge: raw .bin bootloader loads at address 0', async () => {
  const props = await bootloaderFixture('b.bin', Buffer.from([9, 9]));
  const out = await mergeBootloader(props);
  assert.deepEqual([...(await fs.readFile(out.replace(/\.hex$/, '.bin')))], [9, 9, 3, 4]);
});

test('lock: version applies only to the same platform; drift is LOCK_MISMATCH', () => {
  const lock = { fqbn: 'arduino:avr:uno', platform: { id: 'arduino:avr', version: '1.8.6' }, tools: ['arduino:avr-gcc@7'], libraries: [] };
  assert.equal(lockedVersion(lock, 'arduino:avr:nano'), '1.8.6');
  assert.equal(lockedVersion(lock, 'esp32:esp32:esp32'), undefined);
  const result = { fqbn: 'arduino:avr:uno', platform: { id: 'arduino:avr', version: '1.8.6' }, tools: ['arduino:avr-gcc@7'], libraries: [] };
  checkLock(lock, result);
  assert.throws(() => checkLock(lock, { ...result, libraries: [{ name: 'Servo', version: '1.2.0' }] }), { code: 'LOCK_MISMATCH' });
  checkLock(lock, { ...result, libraries: [{ name: 'Servo', version: '1.2.0' }] }, { libraries: false });
  assert.throws(() => checkLock(lock, { ...result, tools: [] }, { libraries: false }), { code: 'LOCK_MISMATCH' });
});

test('builtin mergehex: argument parsing and overlay merge', async () => {
  assert.deepEqual(parseMergehexArgs(['--merge', 'a.hex', 'b.hex', '--output', 'o.hex', '--quiet']), { inputs: ['a.hex', 'b.hex'], output: 'o.hex' });
  assert.equal(parseMergehexArgs(['--help']), null);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-mh-'));
  await fs.writeFile(path.join(dir, 'a.hex'), ':0400000001020304F2\n:00000001FF\n');
  await fs.writeFile(path.join(dir, 'b.hex'), ':02000200AABB97\n:00000001FF\n');
  const out = await mergeHexFiles([path.join(dir, 'a.hex'), path.join(dir, 'b.hex')], path.join(dir, 'o.hex'));
  assert.equal(await fs.readFile(out, 'utf8'), ':020000040000FA\n:040000000102AABB94\n:00000001FF\n');
});

/* 发现阶段预处理命令（公开规范 “Recipe to run the preprocessor”） */
const cppOnly = () => new PropertyMap([
  ['compiler.cpp.flags', '-c -g -MMD -MD'],
  ['build.library_discovery_phase', '0'],
  ['recipe.cpp.o.pattern', '"g++" {compiler.cpp.flags} -DPHASE={build.library_discovery_phase} {includes} "{source_file}" -o "{object_file}" {compiler.cpp.flags}'],
]);

test('responseFileDigests: option files referenced by @path count, unreadable ones hash as empty', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-opt-'));
  const opt = path.join(dir, 'build.opt');
  await fs.writeFile(opt, '-DONE');
  const [[file, first]] = await responseFileDigests([`gcc "@${opt}" -c a.c`, `gcc "@${opt}" -c b.c`]);
  assert.equal(file, opt);
  await fs.writeFile(opt, '-DTWO');
  const [[, second]] = await responseFileDigests([`gcc @${opt} -c a.c`]);
  assert.notEqual(first, second);
  assert.deepEqual(await responseFileDigests(['gcc -c a.c']), []);
  assert.equal((await responseFileDigests(['gcc @/nonexistent/file'])).length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});

test('preprocCommand: derived from recipe.cpp.o.pattern, -MMD dropped, output to null device', () => {
  const props = cppOnly();
  const before = [...props.map];
  const cmd = preprocCommand(props, '/s/a.cpp', ['/i 1', '/i2']);
  assert.equal(cmd.key, 'recipe.preproc.macros');
  assert.deepEqual(cmd.argv, ['g++', '-c', '-g', '-MD', '-w', '-x', 'c++', '-E', '-DPHASE=1',
    '-I/i 1', '-I/i2', '/s/a.cpp', '-o', os.devNull, '-c', '-g', '-MD', '-P']);
  assert.match(cmd.line, /-MMD/);
  assert.deepEqual([...props.map], before);
});

test('preprocCommand: platform recipe and flags win; empty includes add no args', () => {
  const props = cppOnly().set('recipe.preproc.macros', 'cc {preproc.macros.flags} {includes} {source_file} -o {preprocessed_file_path}')
    .set('preproc.macros.flags', '-E -P');
  assert.deepEqual(preprocCommand(props, 'C:\\s\\a.cpp', []).argv, ['cc', '-E', '-P', 'C:\\s\\a.cpp', '-o', os.devNull]);
});

test('preprocCommand: no recipe at all is RECIPE_MISSING', () => {
  assert.throws(() => preprocCommand(new PropertyMap([['recipe.preproc.macros', '']]), 'a.cpp', []), (e) => e.code === 'RECIPE_MISSING' && e.exit === 3);
});

test('preprocCommand: suppresses GCC output comments and markers while preserving custom and traditional recipes', () => {
  const command = (exe, flags) => preprocCommand(new PropertyMap([
    ['recipe.preproc.macros', `${exe} ${flags} {source_file}`],
  ]), 'main.cpp', []).argv;
  assert.deepEqual(command('avr-g++-12.2.exe', '-E -C -CC'), ['avr-g++-12.2.exe', '-E', 'main.cpp', '-P']);
  assert.deepEqual(command('custom-compiler', '-E -C -CC'), ['custom-compiler', '-E', '-C', '-CC', 'main.cpp']);
  assert.deepEqual(command('gcc', '-E -traditional-cpp -C -CC'), ['gcc', '-E', '-traditional-cpp', '-C', '-CC', 'main.cpp']);
  assert.deepEqual(command('gcc', '-c -C -CC'), ['gcc', '-c', '-C', '-CC', 'main.cpp']);
});

/* Windows 上 GCC 的 @响应文件与 binutils 读文件对非 ASCII 绝对路径解码不一致：工具以构建目录为 cwd，路径改为相对它 */
const onWindows = { skip: process.platform !== 'win32' && 'Windows-only path encoding' };

test('buildRecipeContext: an ASCII build path is left untouched', () => {
  // Recipe-only input: the host temporary directory may itself contain Unicode.
  const buildPath = process.platform === 'win32' ? 'C:/iterb-ascii-build' : '/tmp/iterb-ascii-build';
  const props = cppOnly().set('build.path', buildPath);
  const context = buildRecipeContext(props, { label: 'x' });
  assert.equal(context.props, props);
  assert.deepEqual(context.opts, { label: 'x' });
  assert.equal(context.file('C:\\abs\\a.o'), 'C:\\abs\\a.o');
});

test('buildRecipeContext: a non-ASCII build path becomes the tool cwd and recipe paths become relative', onWindows, async () => {
  const build = path.join(os.tmpdir(), '项目 𠮷', 'build');
  const props = cppOnly().set('build.path', build).set('build.source.path', path.join(build, '..', 'sketch'));
  const context = buildRecipeContext(props);
  assert.equal(context.opts.cwd, build);
  assert.equal(context.props.get('build.path'), '.');
  assert.equal(context.props.get('build.source.path'), path.join('..', 'sketch'));
  assert.equal(props.get('build.path'), build, 'the original properties keep the absolute path for artifacts and cache identity');
  const cmd = unitCommand(props, { source: path.join(build, 'sketch', 'a.cpp'), object: path.join(build, 'sketch', 'a.cpp.o'), includes: [path.join(build, 'inc')] });
  assert.equal(cmd.cwd, build);
  /* 工具要打开的路径一律 ASCII；-fdebug-prefix-map 的值不是 GCC 要打开的文件，只与 GCC 自己的 getcwd 字符串比较前缀，
   * 两者经同一次 ANSI 代码页转换（代码页外的字符两边都是 ?），对不上时只是不映射（目标文件缓存按嵌入处理） */
  const map = `-fdebug-prefix-map=${build}=.`;
  assert.equal(cmd.argv.at(-1), map, 'the build-directory cwd is mapped out of the debug info');
  assert.ok(cmd.argv.filter((a) => a !== map).every((a) => [...a].every((c) => c.codePointAt(0) < 0x80)), `argv stays ASCII: ${cmd.argv.join(' ')}`);
  assert.ok(cmd.argv.includes(path.join('sketch', 'a.cpp')));
});

test('responseFileDigests and mergehex resolve relative paths against the recipe cwd', onWindows, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '响应-'));
  await fs.writeFile(path.join(dir, 'build.opt'), '-DONE');
  const [[file, digest]] = await responseFileDigests(['gcc @build.opt -c a.c'], dir);
  assert.equal(file, 'build.opt');
  const [[, absolute]] = await responseFileDigests([`gcc @${path.join(dir, 'build.opt')} -c a.c`]);
  assert.equal(digest, absolute);
  await fs.writeFile(path.join(dir, 'a.hex'), ':0100000001FE\n:00000001FF\n');
  await fs.writeFile(path.join(dir, 'b.hex'), ':0100100002ED\n:00000001FF\n');
  assert.equal(await builtin({ argv: ['mergehex', '-m', 'a.hex', 'b.hex', '-o', 'out.hex'] }, { cwd: dir }), true);
  assert.match(await fs.readFile(path.join(dir, 'out.hex'), 'utf8'), /:0100100002ED/);
  await fs.rm(dir, { recursive: true, force: true });
});
