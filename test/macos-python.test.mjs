/**
 * [INPUT]: 依赖 fake-platform 离线编译夹具、runDoctor、ensureReferencedTools、build 和可替换的子进程入口。
 * [OUTPUT]: 验证 macOS 分区生成使用体检通过的 Python，缺失时在编译前报告，保留平台覆盖及其他宿主行为。
 * [POS]: test 的宿主依赖回归，模拟未安装开发工具的 Mac 和带独立 Python 的 Mac。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import child from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureReferencedTools, resolveBoard } from '../src/arduino/context.mjs';
import { build } from '../src/build/index.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { FQBN, fakeContext } from './fake-platform.mjs';

// 固定系统占位程序，避免测试机上的 Python 或开发工具改变结果。
async function setup(t, { python, platform = 'darwin', searchPath = '/usr/bin:/bin' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-mac-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const phases = [];
  const ctx = await fakeContext(root, (e) => { if (e.kind === 'phase') phases.push(e.phase); });
  const dir = path.join(root, 'home/packages/fake/hardware/fake/1.0.0');
  const local = path.join(dir, 'platform.local.txt');
  await fs.writeFile(local, [
    'tools.partition.cmd=python3 "{runtime.platform.path}/tools/gen_esp32part.py"',
    'recipe.objcopy.partitions.bin.pattern={tools.partition.cmd} -q "{build.path}/partitions.csv" "{build.path}/{build.project_name}.partitions.bin"',
  ].join('\n'));
  const sketch = path.join(root, 'test');
  await fs.mkdir(sketch);
  await fs.writeFile(path.join(sketch, 'test.ino'), 'void setup() {}\nvoid loop() {}\n');
  const spawn = child.spawn;
  const calls = [];
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  const oldPath = process.env.PATH;
  Object.defineProperty(process, 'platform', { value: platform });
  if (platform !== 'win32') process.env.PATH = searchPath;
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', async (file, ...rest) => {
    if (file === '/usr/bin/python3' || file === python) return file;
    if (path.basename(file) === 'python3') throw new Error('missing');
    return realpath(file, ...rest);
  });
  t.mock.method(child, 'spawn', (cmd, args, options) => {
    const reply = (program) => spawn(process.execPath, ['-e', program], options);
    if (cmd === '/usr/bin/xcode-select') return reply(python === '/usr/bin/python3' ? 'process.exitCode = 0' : 'process.exitCode = 1');
    if (cmd === 'arch') return reply('process.exitCode = 0');
    if (path.basename(cmd) !== 'python3') return spawn(cmd, args, options);
    calls.push([cmd, ...args]);
    if (cmd !== python) return reply('console.error("xcode-select: note: No developer tools were found");process.exitCode = 1');
    if (args.includes('--version')) return reply('console.log("Python 3.12.7")');
    return reply(`require('node:fs').writeFileSync(${JSON.stringify(args.at(-1))}, 'partition bytes')`);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', previous);
    process.env.PATH = oldPath;
  });
  return { ctx, calls, phases, local, compile: () => build(ctx, { fqbn: FQBN, sketch, platformVersion: '1.0.0' }) };
}

const unixHost = { skip: process.platform === 'win32' };

test('macOS: partition recipe reports the missing Python before compiling, including doctor', unixHost, async (t) => {
  const { ctx, calls, phases, compile } = await setup(t);
  await assert.rejects(compile(), { code: 'HOST_TOOL_MISSING', message: /python3/i, fix: /Command Line Tools/ });
  assert.deepEqual(phases, []);
  const report = await runDoctor(ctx);
  assert.equal(report.ok, false);
  const check = report.checks.find((c) => c.name === 'python3');
  assert.equal(check.ok, false);
  assert.match(check.fix, /Command Line Tools/);
  assert.doesNotMatch(JSON.stringify(check), /\//);
  assert.equal(calls.some(([cmd]) => cmd === '/usr/bin/python3'), false, 'do not launch the Apple installer stub');
});

test('macOS: Finder PATH omits Homebrew, the tested executable runs the real recipe arguments', unixHost, async (t) => {
  const python = '/opt/homebrew/bin/python3';
  const { ctx, calls, compile } = await setup(t, { python });
  const report = await runDoctor(ctx);
  const built = await compile();
  assert.ok(report.checks.some((c) => c.name === 'python3' && c.ok));
  assert.equal(process.env.PATH, '/usr/bin:/bin');
  const partitions = calls.filter((argv) => argv.includes('-q'));
  assert.equal(partitions.length, 1);
  assert.equal(partitions[0][0], python);
  assert.match(partitions[0][1], /gen_esp32part\.py$/);
  assert.equal(await fs.readFile(path.join(built.buildDir, 'test.ino.partitions.bin'), 'utf8'), 'partition bytes');
});

test('macOS: retain working system Python and preserve the script arguments', unixHost, async (t) => {
  const python = '/usr/bin/python3';
  const { calls, compile } = await setup(t, { python });
  await compile();
  assert.deepEqual(calls.map(([cmd]) => cmd), [python, python]);
  assert.match(calls[1][1], /gen_esp32part\.py$/);
  assert.equal(calls[1][2], '-q');
});

test('macOS: an explicit python3 on PATH takes precedence even when its directory contains spaces', unixHost, async (t) => {
  const python = '/custom path/bin/python3';
  const { calls, compile } = await setup(t, { python, searchPath: '/custom path/bin:/usr/bin' });
  await compile();
  assert.deepEqual(calls.map(([cmd]) => cmd), [python, python]);
});

test('macOS: platform.local override without Python needs no Python probe', unixHost, async (t) => {
  const { ctx, calls, compile, local } = await setup(t);
  await fs.appendFile(local, '\nrecipe.objcopy.partitions.bin.pattern=\n');
  const report = await runDoctor(ctx);
  assert.equal(report.checks.some((c) => c.name === 'python3'), false);
  await compile();
  assert.deepEqual(calls, []);
});

test('macOS: only bind the referenced tool, preserve recipe text, arguments and runtime variables', unixHost, async (t) => {
  const python = '/opt/homebrew/bin/python3';
  const { ctx, calls } = await setup(t, { python });
  const board = await resolveBoard(ctx, FQBN, { version: '1.0.0' });
  const { props } = board;
  const key = 'recipe.objcopy.partitions.bin.pattern';
  const raw = props.get(key);
  const tool = 'tools.partition.cmd';
  const original = props.get(tool);
  props.set('tools.other.cmd', 'python3 unrelated.py');
  await ensureReferencedTools(ctx, board, ['recipe.objcopy.hex.pattern']);
  assert.deepEqual(calls, []);
  assert.equal(props.get(tool), original);
  await ensureReferencedTools(ctx, board, [key]);
  assert.equal(props.get(key), raw);
  assert.equal(props.get(tool), original.replace('python3', `"${python}"`));
  assert.equal(props.get('tools.other.cmd'), 'python3 unrelated.py');
  props.set('runtime.platform.path', '/new path');
  assert.match(props.resolve(key), /"\/new path\/tools\/gen_esp32part\.py" -q/);
});

test('macOS: do not rewrite a user interpreter or a command written inline', unixHost, async (t) => {
  const { ctx, calls } = await setup(t);
  const board = await resolveBoard(ctx, FQBN, { version: '1.0.0' });
  const key = 'recipe.objcopy.partitions.bin.pattern';
  board.props.set('tools.partition.cmd', '"/custom path/python3" "{runtime.platform.path}/gen.py"');
  await ensureReferencedTools(ctx, board, [key]);
  assert.equal(board.props.get('tools.partition.cmd'), '"/custom path/python3" "{runtime.platform.path}/gen.py"');
  board.props.set(key, 'python3 custom.py');
  await ensureReferencedTools(ctx, board, [key]);
  assert.equal(board.props.get(key), 'python3 custom.py');
  assert.deepEqual(calls, []);
});

test('Windows and Linux: unqualified python3 remains on PATH, no macOS probe', async (t) => {
  const platform = process.platform === 'win32' ? 'win32' : 'linux';
  const { calls, compile, ctx } = await setup(t, { python: 'python3', platform });
  const report = await runDoctor(ctx);
  assert.equal(report.checks.some((c) => c.name === 'python3'), false);
  await compile();
  assert.deepEqual(calls.map(([cmd]) => cmd), ['python3']);
});
