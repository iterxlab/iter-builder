/**
 * [INPUT]: 依赖 src/native/cmd-shell.mjs、src/arduino/properties.mjs 的 splitQuoted、src/core/proc.mjs 的 run。
 * [OUTPUT]: cmd /c 子集的回归：哪些形态接管、哪些交还真 cmd；Windows 上与真 cmd.exe 对同一初始文件状态执行后的结果逐字节（含复制保留的修改时间）一致。
 * [POS]: test 的 native 测试；用例就是 ESP32 平台 3.3.x 的 Windows 钩子形态（路径换成临时目录，含空格与非 ASCII）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { splitQuoted } from '../src/arduino/properties.mjs';
import { run } from '../src/core/proc.mjs';
import { planCmd, runCmd, windowsCommandLine } from '../src/native/cmd-shell.mjs';

const onWindows = { skip: process.platform !== 'win32' && 'cmd.exe is Windows-only' };
const BIN = Buffer.from([0x41, 0x0d, 0x0a, 0x1a, 0x00, 0x42, 0xff]); // CRLF、^Z、NUL、无结尾换行：文本模式复制会改坏它

/* 配方经 splitQuoted 变成 argv，与 recipeCommand 相同 */
const argvOf = (line) => splitQuoted(line);

async function tree(dir) {
  const out = {};
  for (const e of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
    const p = path.join(e.parentPath ?? e.path, e.name);
    const rel = path.relative(dir, p);
    out[rel] = e.isDirectory() ? 'dir' : (await fs.readFile(p)).toString('hex');
  }
  return out;
}

/* 同一初始状态分别交给真 cmd 与进程内实现，比较结果树与复制件的修改时间是否跟随源文件 */
async function same(t, setup, line, { expectNative = true, copies = [] } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cmd 壳-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const roots = { real: path.join(base, 'real dir'), mine: path.join(base, 'mine') };
  const results = {};
  for (const [kind, root] of Object.entries(roots)) {
    await fs.mkdir(root, { recursive: true });
    await setup(root);
    const argv = argvOf(line(root));
    if (kind === 'real') {
      const r = await run(argv[0], argv.slice(1), { cwd: root });
      results.realCode = r.code;
    } else {
      results.handled = await runCmd(argv, { cwd: root, env: {} });
    }
    const mtimes = await Promise.all(copies.map(async ([src, dst]) => {
      const [a, b] = await Promise.all([src, dst].map((f) => fs.stat(path.join(root, f)).catch(() => null)));
      return a && b ? a.mtimeMs === b.mtimeMs : null;
    }));
    results[kind] = { tree: await tree(root), mtimes };
  }
  assert.equal(results.handled, expectNative, `in-process: ${line('X')}`);
  assert.equal(results.realCode, 0);
  assert.deepEqual(results.mine, results.real);
}

const write = (root, file, data) => fs.mkdir(path.dirname(path.join(root, file)), { recursive: true }).then(() => fs.writeFile(path.join(root, file), data));
const old = (root, file) => fs.utimes(path.join(root, file), new Date('2020-01-02T03:04:05Z'), new Date('2020-01-02T03:04:05Z'));

test('windowsCommandLine quotes like libuv and refuses what it cannot reproduce', () => {
  assert.equal(windowsCommandLine(['if', 'exist', 'C:\\a b\\c.csv', 'COPY', '/y', 'C:\\x', '']), 'if exist "C:\\a b\\c.csv" COPY /y C:\\x ""');
  assert.equal(windowsCommandLine(['echo', 'a"b']), null);
  assert.equal(windowsCommandLine(['dir', 'C:\\a b\\']), null);
});

test('planCmd only takes forms it fully understands', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cmd-plan-'));
  await fs.writeFile(path.join(dir, 'a'), 'x');
  await fs.writeFile(path.join(dir, 'b'), 'y');
  const plan = (line, env = {}) => planCmd(argvOf(line), { cwd: dir, env });
  assert.equal(await plan('bash -c "true"'), null, 'not cmd');
  assert.equal(await plan('cmd /k type nul > x'), null, '/k');
  assert.equal(await plan('cmd /c echo %PATH% > x'), null, 'variable expansion');
  assert.equal(await plan('cmd /c type nul > x & echo y > z'), null, 'single &');
  assert.equal(await plan('cmd /c type nul | more'), null, 'pipe');
  assert.equal(await plan('cmd /c del a'), null, 'unknown command');
  assert.equal(await plan('cmd /c COPY a b'), null, 'COPY without /y onto an existing file prompts');
  assert.equal(await plan('cmd /c COPY /y a b', { COPYCMD: '/-y' }), null, 'COPYCMD changes the default');
  assert.equal(await plan('cmd /c COPY /y *.txt b'), null, 'wildcard');
  assert.equal(await plan('cmd /c COPY /y a+b c'), null, 'concatenation');
  assert.equal(await plan('cmd /c COPY /y a .'), null, 'directory target');
  assert.equal(await plan('cmd /c COPY /y a newdir\\'), null, 'trailing separator: cmd means a directory');
  assert.equal(await plan('cmd /c type nul > C:foo'), null, 'drive-relative path');
  assert.equal(await plan('cmd /c type nul > \\\\?\\C:\\foo'), null, 'device namespace');
  assert.equal(await plan('cmd /c type nul > nul'), null, 'device name');
  assert.equal(await plan('cmd /c ( echo x > c )'), null, 'echo inside a block');
  assert.equal((await plan('cmd /c type nul > sub\\c'))?.length, 1, 'a plain relative path');
  assert.equal(await plan('cmd /c echo on > x'), null, 'echo on');
  assert.equal(await plan('cmd /c echo x 2> x'), null, 'handle redirect');
  assert.equal(await plan('cmd /c COPY /y a c && if exist c type nul > d'), null, 'condition after an action');
  assert.equal(await plan('cmd /c if exist a type nul > c && type nul > d'), null, 'IF body with &&');
  assert.equal((await plan('cmd /c if exist missing "C:\\tool.exe" --anything > x'))?.length, 0, 'an untaken branch is only parsed');
  assert.equal(await plan('cmd /c if exist a "C:\\tool.exe" --anything'), null, 'an unknown external command on the taken branch');
  const external = async (argv) => (argv[0] === 'C:\\esptool.exe' ? async () => {} : null);
  assert.equal((await planCmd(argvOf('cmd /c IF EXIST missing ( COPY /y a c ) ELSE ( "C:\\esptool.exe" --chip esp32 )'), { cwd: dir, env: {}, external }))?.length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 *  与真 cmd.exe 对照：ESP32 3.3.x platform.txt 的 Windows 钩子形态
 * ------------------------------------------------------------------ */
test('if exist … COPY /y: binary copy, overwrite, modification time follows the source', onWindows, async (t) => {
  const line = (r) => `cmd /c if exist "${r}\\src\\default.csv" COPY /y "${r}\\src\\default.csv" "${r}\\b\\partitions.csv"`;
  const setup = async (r) => { await write(r, 'src/default.csv', BIN); await old(r, 'src/default.csv'); await write(r, 'b/partitions.csv', 'stale'); };
  await same(t, setup, line, { copies: [['src/default.csv', 'b/partitions.csv']] });
  await same(t, (r) => write(r, 'b/partitions.csv', 'stale'), line);
});

test('COPY /y without a condition (sdkconfig, boot_app0.bin)', onWindows, async (t) => {
  await same(t, async (r) => { await write(r, 'libs/sdkconfig', BIN); await old(r, 'libs/sdkconfig'); await fs.mkdir(path.join(r, 'b')); },
    (r) => `cmd /c COPY /y "${r}\\libs\\sdkconfig" "${r}\\b\\sdkconfig"`, { copies: [['libs/sdkconfig', 'b/sdkconfig']] });
});

test('type nul > file and if not exist … type nul > file', onWindows, async (t) => {
  await same(t, (r) => write(r, 'b/file_opts', '-DARDUINO_CORE_BUILD'), (r) => `cmd /c type nul > "${r}\\b/file_opts"`);
  const line = (r) => `cmd /c if not exist "${r}\\b\\build_opt.h" type nul > "${r}\\b\\build_opt.h"`;
  await same(t, (r) => fs.mkdir(path.join(r, 'b')), line);
  await same(t, (r) => write(r, 'b/build_opt.h', '-DKEEP'), line);
});

test('echo > / >> chains write the same bytes (core file_opts, flash_args)', onWindows, async (t) => {
  await same(t, (r) => fs.mkdir(path.join(r, 'b')), (r) => `cmd /c echo "-DARDUINO_CORE_BUILD" > "${r}\\b/file_opts"`);
  await same(t, (r) => write(r, 'b/flash_args', 'old'), (r) => `cmd /c echo --flash-mode dio --flash-freq 80m --flash-size 4MB > "${r}\\b\\flash_args" && echo 0x0 a.bootloader.bin >> "${r}\\b\\flash_args" && echo 0x8000 a.partitions.bin >> "${r}\\b\\flash_args" && echo 0x10000 a.bin >> "${r}\\b\\flash_args"`);
});

test('nested if exist (ESP_SR) and an untaken external command (Insights)', onWindows, async (t) => {
  const sr = (r) => `cmd /c if exist "${r}\\b\\libraries\\ESP_SR" if exist "${r}\\libs\\srmodels.bin" COPY /y "${r}\\libs\\srmodels.bin" "${r}\\b\\srmodels.bin"`;
  await same(t, async (r) => { await write(r, 'libs/srmodels.bin', BIN); await fs.mkdir(path.join(r, 'b/libraries/ESP_SR'), { recursive: true }); }, sr, { copies: [['libs/srmodels.bin', 'b/srmodels.bin']] });
  await same(t, async (r) => { await write(r, 'libs/srmodels.bin', BIN); await fs.mkdir(path.join(r, 'b/libraries'), { recursive: true }); }, sr);
  await same(t, (r) => fs.mkdir(path.join(r, 'b')), (r) => `cmd /c if exist "${r}\\b\\libraries\\Insights" "${r}\\tools\\gen_insights_package.exe" ${r}\\b a.ino "${r}\\sketch"`);
});

test('IF EXIST … ( COPY ) ELSE ( IF EXIST … ( COPY ) ELSE ( esptool ) ): the copy branches', onWindows, async (t) => {
  const line = (r) => `cmd /c IF EXIST "${r}\\sketch\\bootloader.bin" ( COPY /y "${r}\\sketch\\bootloader.bin" "${r}\\b\\a.bootloader.bin" ) ELSE ( IF EXIST "${r}\\variant\\custom.bin" ( COPY "${r}\\variant\\custom.bin" "${r}\\b\\a.bootloader.bin" ) ELSE ( "${r}\\esptool.exe" --chip esp32s3 elf2image -o "${r}\\b\\a.bootloader.bin" "${r}\\boot.elf" ) )`;
  await same(t, async (r) => { await write(r, 'sketch/bootloader.bin', BIN); await write(r, 'variant/custom.bin', 'v'); await write(r, 'b/a.bootloader.bin', 'old'); }, line);
  await same(t, async (r) => { await write(r, 'variant/custom.bin', BIN); await fs.mkdir(path.join(r, 'b')); }, line, { copies: [['variant/custom.bin', 'b/a.bootloader.bin']] });
});
