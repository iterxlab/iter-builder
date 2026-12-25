/**
 * [INPUT]: core/ascii-home 的 resolveHome / hostPathMap / acquireSharedAlias，context 的 createContext，api 门面，fake-platform 的假平台（ITERB_FAKE_ASCII_ONLY 扮演 Windows GNU ld），真实目录 junction 与 PowerShell ACL。
 * [OUTPUT]: Windows 非 ASCII ITERB_HOME 的执行目录：含空格与中文 → 共享 ASCII alias（跨调用、跨进程同一路径，不留暂存目录）；ASCII → 不动；
 *           逻辑路径非 ASCII 而真实路径 ASCII → 用真实路径；已是 alias 的输入幂等；junction 指向别处 / 多余条目 → HOME_ALIAS_CONFLICT；空根重建；
 *           结果、错误、日志映射回宿主路径，请求映射到执行路径（写时复制，宿主对象原样）；假 ld 在修复前失败、修复后链接成功。
 * [POS]: core/ascii-home 与 context/api 宿主边界的回归；Windows 用例在测试自己的 TEMP/PUBLIC 下建 alias，结束时只删 junction 与空目录。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as api from '../src/api.mjs';
import { createContext } from '../src/context.mjs';
import { ALIAS_NAME, ALIAS_PREFIX, hostLogger, hostPathMap, isAscii, resolveHome, sameJunctionTarget } from '../src/core/ascii-home.mjs';
import { IterError } from '../src/core/errors.mjs';
import { ensureReferencedTools, resolveBoard } from '../src/arduino/context.mjs';
import { FQBN, INDEX_URL, fixture } from './fake-platform.mjs';

const execFileAsync = promisify(execFile);
const win = process.platform === 'win32';
const CONTEXT_URL = pathToFileURL(fileURLToPath(new URL('../src/context.mjs', import.meta.url))).href;

/* ---------------- 纯映射（所有平台） ---------------- */

const LOGICAL = 'C:\\Users\\张三\\.iterx\\runtime\\iterb';
const EXEC = 'C:\\Users\\Public\\ix-fw-0123456789abcdef\\runtime';

test('hostPathMap maps execution paths back to the host path, both slash forms, only at path boundaries', () => {
  const m = hostPathMap({ logical: LOGICAL, exec: EXEC, via: 'alias' });
  assert.equal(m.toHost(`${EXEC}\\cache\\a.o`), `${LOGICAL}\\cache\\a.o`);
  assert.equal(m.toHost(`ld: ${EXEC.replaceAll('\\', '/')}/lib/x.a: error`), `ld: ${LOGICAL.replaceAll('\\', '/')}/lib/x.a: error`);
  assert.equal(m.toHost(`"${EXEC}" and ${EXEC}`), `"${LOGICAL}" and ${LOGICAL}`);
  assert.equal(m.toHost(`${EXEC}2\\x`), `${EXEC}2\\x`, 'a longer sibling name is not the home');
  assert.equal(m.toExec(`${LOGICAL}\\cache\\builds\\1`), `${EXEC}\\cache\\builds\\1`);
  assert.equal(hostPathMap({ logical: LOGICAL, exec: LOGICAL, via: 'direct' }), null);
});

test('hostPathMap copies on write: untouched subtrees, buffers, callbacks and live objects stay the same objects', () => {
  const m = hostPathMap({ logical: LOGICAL, exec: EXEC, via: 'alias' });
  const control = {};
  const bytes = Buffer.from('x');
  const onEvent = () => {};
  const signal = new AbortController().signal;
  const unchanged = { a: 1, list: ['x', { y: 'z' }] };
  const req = { sketch: 'D:\\proj', control, eeprom: [{ at: 0, data: bytes }], onEvent, signal, unchanged, artifact: { buildDir: `${LOGICAL}\\cache\\b`, artifacts: [{ path: `${LOGICAL}\\cache\\b\\f.bin` }] } };
  const out = m.toExec(req);
  assert.notEqual(out, req);
  assert.equal(out.control, control);
  assert.equal(out.eeprom, req.eeprom);
  assert.equal(out.onEvent, onEvent);
  assert.equal(out.signal, signal);
  assert.equal(out.unchanged, unchanged);
  assert.equal(out.artifact.buildDir, `${EXEC}\\cache\\b`);
  assert.equal(out.artifact.artifacts[0].path, `${EXEC}\\cache\\b\\f.bin`);
  assert.equal(req.artifact.buildDir, `${LOGICAL}\\cache\\b`, 'the host request is not mutated');
  assert.deepEqual(m.toHost(out), req, 'round trip');
  const noPaths = { a: [1, 'b'] };
  assert.equal(m.toHost(noPaths), noPaths);
  const cyclic = { p: EXEC }; cyclic.self = cyclic;
  assert.equal(m.toHost(cyclic).p, LOGICAL);
});

test('hostPathMap rewrites errors in place and the logger receives host paths', () => {
  const m = hostPathMap({ logical: LOGICAL, exec: EXEC, via: 'alias' });
  const e = new IterError('COMMAND_FAILED', `link failed in ${EXEC}`, { fix: `remove ${EXEC}\\cache`, details: { command: `"${EXEC}\\g++"`, stderr: `${EXEC.replaceAll('\\', '/')}/ld.exe: x`, exit: 1 } });
  assert.equal(m.hostError(e), e);
  assert.equal(e.message, `link failed in ${LOGICAL}`);
  assert.equal(e.fix, `remove ${LOGICAL}\\cache`);
  assert.deepEqual(e.details, { command: `"${LOGICAL}\\g++"`, stderr: `${LOGICAL.replaceAll('\\', '/')}/ld.exe: x`, exit: 1 });
  const seen = [];
  const log = hostLogger({ step: (...a) => seen.push(a), phase: (o) => seen.push(o) }, m);
  log.step(`install into ${EXEC}`, 2);
  log.phase({ phase: 'link', file: `${EXEC}\\x` });
  assert.deepEqual(seen, [[`install into ${LOGICAL}`, 2], { phase: 'link', file: `${LOGICAL}\\x` }]);
});

test('api operations map requests to the execution home and results and errors back to the host home', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-ascii-api-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const exec = path.join(root, 'exec');
  const logical = path.join(root, '逻辑 home');
  const ctx = { env: {}, hostPaths: hostPathMap({ logical, exec, via: 'alias' }) };
  const made = await api.newSketch(ctx, path.join(logical, 'Blink'));
  assert.deepEqual(made, { dir: path.join(logical, 'Blink'), file: path.join(logical, 'Blink', 'Blink.ino') });
  assert.ok(await fs.stat(path.join(exec, 'Blink', 'Blink.ino')), 'the operation ran in the execution home');
  await assert.rejects(fs.stat(logical), { code: 'ENOENT' });
  await assert.rejects(api.newSketch(ctx, path.join(logical, 'Blink')), (e) => e.code === 'SKETCH_EXISTS' && e.message.includes(logical) && !e.message.includes(exec));
});

test('non-Windows and ASCII homes resolve to themselves', async () => {
  const unicode = path.resolve('张三', '.iterb');
  assert.deepEqual(await resolveHome({ ITERB_HOME: unicode }, { platform: 'linux' }), { logical: unicode, exec: unicode, via: 'direct' });
  const ascii = path.resolve('ascii-home');
  assert.deepEqual(await resolveHome({ ITERB_HOME: ascii }, { platform: 'win32' }), { logical: ascii, exec: ascii, via: 'direct' });
  assert.ok(sameJunctionTarget('\\??\\C:\\Users\\X\\Home\\', 'c:\\users\\x\\home'));
  assert.ok(sameJunctionTarget('\\\\?\\C:\\a', 'C:\\a'));
  assert.ok(!sameJunctionTarget('C:\\a', 'C:\\b'));
});

/* ---------------- Windows：真实 junction 与 ACL ---------------- */

/** 测试自己的 TEMP / PUBLIC（ASCII），alias 都建在这里；结束时先删 junction，再删目录树 */
async function windowsWorkspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-ascii-home-'));
  const temp = path.join(root, 'tmp'); const pub = path.join(root, 'pub');
  await fs.mkdir(temp); await fs.mkdir(pub);
  const home = path.join(root, '中文 测试', '.iterx', 'runtime', 'iterb');
  await fs.mkdir(home, { recursive: true });
  const links = [];
  t.after(async () => {
    for (const link of links) await fs.unlink(link);
    for (const base of [temp, pub]) {
      for (const name of await fs.readdir(base)) {
        const link = path.join(base, name, ALIAS_NAME);
        if ((await fs.lstat(link).catch(() => null))?.isSymbolicLink()) await fs.unlink(link);
      }
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const env = { ITERB_HOME: home, TEMP: temp, TMP: temp, PUBLIC: pub, SystemRoot: process.env.SystemRoot, ITERB_INDEXES: INDEX_URL, ITERB_MIRROR: 'off', ITERB_REUSE_ARDUINO: '0', ITERB_JOBS: '2' };
  return { root, temp, pub, home, env, links };
}

const skipWin = !win ? 'Windows only' : (!isAscii(os.tmpdir()) ? 'requires an ASCII TEMP for the test roots' : false);

test('Windows: a non-ASCII ITERB_HOME with spaces runs through one stable ASCII alias', { skip: skipWin }, async (t) => {
  const w = await windowsWorkspace(t);
  await fs.writeFile(path.join(w.home, 'probe.txt'), 'real');
  const ctx = await createContext({ env: w.env, quiet: true });
  const alias = ctx.env.ITERB_HOME;
  assert.ok(isAscii(alias), alias);
  /* 候选根按合同取 TEMP 的长路径；测试的 TEMP 可能是 8.3 短名写法（C:\Users\RUNNER~1），期望值同样取真实路径 */
  assert.equal(path.dirname(path.dirname(alias)), await fs.realpath(w.temp), 'first candidate root is the current user TEMP');
  assert.match(path.basename(path.dirname(alias)), /^ix-fw-[0-9a-f]{16}$/);
  assert.equal(path.basename(alias), ALIAS_NAME);
  assert.equal(ctx.hostPaths.logical, w.home);
  assert.equal(ctx.hostPaths.via, 'alias');
  assert.equal(await fs.readFile(path.join(alias, 'probe.txt'), 'utf8'), 'real');
  assert.equal(w.env.ITERB_HOME, w.home, 'the host env is not mutated');
  assert.equal((await createContext({ env: w.env, quiet: true })).env.ITERB_HOME, alias, 'same alias on every call');
  assert.equal((await createContext({ env: { ...w.env, ITERB_HOME: `${w.home}\\` }, quiet: true })).env.ITERB_HOME, alias, 'same alias for another spelling');
  assert.deepEqual(await fs.readdir(w.temp), [path.basename(path.dirname(alias))], 'no staging directory left behind');

  /* 旧宿主自己给 alias：已是 ASCII，原样使用 */
  const env = { ...w.env, ITERB_HOME: alias };
  const again = await createContext({ env, quiet: true });
  assert.equal(again.env, env);
  assert.equal(again.hostPaths, undefined);

  /* 临时文件清理删了 junction、留下空根：重建同一路径 */
  await fs.unlink(alias);
  assert.equal((await createContext({ env: w.env, quiet: true })).env.ITERB_HOME, alias);
  assert.equal(await fs.readFile(path.join(alias, 'probe.txt'), 'utf8'), 'real');
});

test('Windows: ASCII homes are untouched and an ASCII real path is used directly', { skip: skipWin }, async (t) => {
  const w = await windowsWorkspace(t);
  const env = { ...w.env, ITERB_HOME: path.join(w.root, 'ascii-home') };
  const ctx = await createContext({ env, quiet: true });
  assert.equal(ctx.env, env, 'env is passed through unchanged');
  assert.equal(ctx.hostPaths, undefined);
  const real = path.join(w.root, 'real-ascii');
  await fs.mkdir(real);
  const logical = path.join(w.root, '链接 home');
  await fs.symlink(real, logical, 'junction');
  w.links.push(logical);
  const viaReal = await createContext({ env: { ...w.env, ITERB_HOME: logical }, quiet: true });
  assert.equal(viaReal.env.ITERB_HOME, await fs.realpath(logical));
  assert.equal(viaReal.hostPaths.via, 'realpath');
  assert.deepEqual(await fs.readdir(w.temp), [], 'no alias is created');
});

test('Windows: an alias junction pointing elsewhere or foreign content is refused, not deleted', { skip: skipWin }, async (t) => {
  const w = await windowsWorkspace(t);
  const alias = (await createContext({ env: w.env, quiet: true })).env.ITERB_HOME;
  const other = path.join(w.root, 'other');
  await fs.mkdir(other);
  await fs.unlink(alias);
  await fs.symlink(other, alias, 'junction');
  await assert.rejects(createContext({ env: w.env, quiet: true }), (e) => {
    assert.equal(e.code, 'HOME_ALIAS_CONFLICT');
    assert.match(e.message, /points to .*other/);
    assert.equal(e.details.alias, alias);
    assert.match(e.fix, /rmdir/);
    return true;
  });
  assert.ok(sameJunctionTarget(await fs.readlink(alias), other), 'the foreign junction is left alone');
  await fs.unlink(alias);
  await fs.writeFile(path.join(path.dirname(alias), 'note.txt'), 'x');
  await assert.rejects(createContext({ env: w.env, quiet: true }), { code: 'HOME_ALIAS_CONFLICT' });
  assert.ok(await fs.stat(path.join(path.dirname(alias), 'note.txt')));
});

test('Windows: concurrent processes acquire one consistent alias', { skip: skipWin }, async (t) => {
  const w = await windowsWorkspace(t);
  const script = `const { createContext } = await import(${JSON.stringify(CONTEXT_URL)}); process.stdout.write((await createContext({ quiet: true })).env.ITERB_HOME);`;
  const runs = await Promise.all(Array.from({ length: 6 }, () => execFileAsync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...w.env }, timeout: 120_000 })));
  const aliases = new Set(runs.map((r) => r.stdout));
  assert.equal(aliases.size, 1, [...aliases].join(', '));
  const [alias] = aliases;
  assert.ok(isAscii(alias));
  assert.ok(sameJunctionTarget(await fs.readlink(alias), await fs.realpath(w.home)));
  assert.deepEqual((await fs.readdir(w.temp)).filter((n) => n.startsWith(ALIAS_PREFIX)), [path.basename(path.dirname(alias))], 'one published root, no staging leftovers');
});

test('Windows: a build whose native tools reject non-ASCII argv links through the alias, results map back', { skip: skipWin }, async (t) => {
  const w = await windowsWorkspace(t);
  process.env.ITERB_FAKE_ASCII_ONLY = '1';
  t.after(() => { delete process.env.ITERB_FAKE_ASCII_ONLY; });
  const events = [];
  const ctx = await createContext({ env: w.env, onEvent: (e) => events.push(e), fetch: fixture(), verbose: true });
  const board = await resolveBoard(ctx, FQBN, { version: '1.0.0' });
  await ensureReferencedTools(ctx, board, board.props.keys().filter((k) => k.startsWith('recipe.')));
  const sketch = path.join(w.root, 'Blink');
  await fs.mkdir(sketch);
  await fs.writeFile(path.join(sketch, 'Blink.ino'), 'void setup() {}\nvoid loop() {}\n');

  /* 根因对照：同一构建直接用含中文的 ITERB_HOME（修复前的行为）就像 ld 一样找不到文件 */
  const unaliased = { ...ctx, env: { ...ctx.env, ITERB_HOME: w.home }, hostPaths: undefined };
  await assert.rejects(api.build(unaliased, { sketch, fqbn: FQBN, platformVersion: '1.0.0' }), (e) => /cannot find -lspi_flash/.test(`${e.details?.stderr ?? ''}${e.message}`));

  const r = await api.build(ctx, { sketch, fqbn: FQBN, platformVersion: '1.0.0' });
  assert.ok(r.buildDir.startsWith(`${w.home}\\cache\\`), r.buildDir);
  assert.ok(r.platform.dir.startsWith(w.home), r.platform.dir);
  for (const a of r.artifacts) assert.ok(a.path.startsWith(w.home) && (await fs.stat(a.path)), a.path);
  const text = JSON.stringify(events);
  assert.ok(!text.includes(ALIAS_PREFIX), 'events carry host paths only');
  assert.ok(events.some((e) => e.type === 'verbose' && e.message?.includes(w.home)), 'verbose command lines are mapped back');

  await fs.writeFile(path.join(sketch, 'Blink.ino'), '// ITERB_BROKEN\nvoid setup() {}\nvoid loop() {}\n');
  await assert.rejects(api.build(ctx, { sketch, fqbn: FQBN, platformVersion: '1.0.0' }), (e) => {
    assert.equal(e.code, 'COMMAND_FAILED');
    assert.ok(e.details.command.includes(w.home) && !e.details.command.includes(ALIAS_PREFIX), e.details.command);
    return true;
  });
});
