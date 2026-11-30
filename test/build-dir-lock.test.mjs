/**
 * [INPUT]: 依赖 ./fake-platform 的离线假平台（ITERB_HANG_COMPILE 让编译等 ITERB_FAKE_GATE 放行，事件与 pid 记进 ITERB_FAKE_LOG）、src/build/index.mjs 的 build（在子进程里跑）。
 * [OUTPUT]: 构建目录的跨进程互斥回归：两个进程同时构建同一 sketch、同一构建目录（同一个 cache/builds/<键>）时，后来的一个等前一个整次构建结束才动这个目录——
 *           前一个的编译挂着时，后一个既不编译也不结束；放行后两个都成功，后一个复用前一个的结果（不再链接）。
 *           没有这把锁时，第二个进程在第一个编译、链接的同时清空 / 重写同一目录（2026-11-16 两个 test:sim 进程并行：ENOENT 的 .o 与临时文件、截断的 ELF、link / objcopy / size 失败、core.a EBUSY）。
 * [POS]: test 的构建流水线并发测试；不联网、不需要真工具链。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fakeContext } from './fake-platform.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* 子进程：用同一个 ITERB_HOME 的假平台构建一次，结果（或错误码）作为一行 JSON 打到 stdout */
const CHILD = `
import { build } from ${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'build', 'index.mjs')).href)};
import { FQBN, fakeContext } from ${JSON.stringify(pathToFileURL(path.join(HERE, 'fake-platform.mjs')).href)};
const [root, sketch, buildDir] = process.argv.slice(2);
const ctx = await fakeContext(root);
try {
  const r = await build(ctx, { sketch, fqbn: FQBN, platformVersion: '1.0.0', buildDir });
  console.log(JSON.stringify({ ok: true, linkSkipped: r.compiled.linkSkipped, artifacts: r.artifacts.map((a) => a.name) }));
} catch (e) { console.log(JSON.stringify({ ok: false, code: e.code, message: e.message })); }
`;

function runChild(script, args, env) {
  const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve) => child.on('exit', (code) => resolve({ code, out, err, result: out.trim() ? JSON.parse(out.trim().split('\n').at(-1)) : null })));
  return { pid: child.pid, done, exited: () => child.exitCode !== null };
}

const events = async (log) => (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => {
  const at = l.lastIndexOf(' ');
  return { what: l.slice(0, at), pid: Number(l.slice(at + 1)) };
});

async function until(cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 25)); }
  return false;
}

test('two processes building the same sketch into the same build dir take turns: the second neither compiles nor finishes while the first holds it, then reuses its result', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-buildlock-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fakeContext(root); // 假平台与工具先装好，两个子进程都不再下载
  const sketch = path.join(root, 'blink');
  await fs.mkdir(sketch, { recursive: true });
  await fs.writeFile(path.join(sketch, 'blink.ino'), '// ITERB_HANG_COMPILE\nvoid setup() {}\nvoid loop() {}\n');
  const buildDir = path.join(root, 'home', 'cache', 'builds', 'same-key');
  const script = path.join(root, 'child.mjs');
  await fs.writeFile(script, CHILD);
  const log = path.join(root, 'events.log'); const gate = path.join(root, 'gate');
  const env = { ITERB_FAKE_LOG: log, ITERB_FAKE_GATE: gate };

  const a = runChild(script, [root, sketch, buildDir], env);
  t.after(() => fs.writeFile(gate, '').catch(() => {}));
  assert.ok(await until(async () => (await events(log)).some((e) => e.what === 'compile-start'), 20_000), 'the first build reaches its (held) compile');

  const b = runChild(script, [root, sketch, buildDir], env);
  /* 观察窗口要短于假编译器的自放行（约 5 s）：第一次编译挂着期间，没有锁的第二个进程会在这里开始编译同一目录 */
  const raced = await until(async () => b.exited() || (await events(log)).filter((e) => e.what === 'compile-start').length > 1, 2500);
  const seen = await events(log);
  assert.equal(raced, false, `while the first build held the dir the second one ${b.exited() ? 'finished' : 'started compiling'}: ${JSON.stringify(seen)}`);

  await fs.writeFile(gate, '');
  const [ra, rb] = await Promise.all([a.done, b.done]);
  assert.deepEqual([ra.code, rb.code], [0, 0], `${ra.err}\n${rb.err}`);
  assert.equal(ra.result.ok, true, JSON.stringify(ra.result));
  assert.equal(rb.result.ok, true, JSON.stringify(rb.result));
  assert.equal(rb.result.linkSkipped, true, 'the second build found the first one\'s output up to date');
  assert.deepEqual(rb.result.artifacts, ra.result.artifacts);
  assert.equal(await fs.stat(`${buildDir}.lock`).then(() => true, () => false), false, 'the lock is released');
});
