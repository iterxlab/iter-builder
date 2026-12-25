/**
 * [INPUT]: 依赖 ./fake-platform 的离线假平台，src/api.mjs 的 build / simulate 门面，core/tool-output、core/fsx、core/proc、store/extract、sim/engines 的 qemu / renode，device/monitor；模拟器用 node 脚本顶替。
 * [OUTPUT]: 外部工具失败的表述回归：编译输出再长首条根因也在消息与 details 里、完整输出落盘；没有时限误杀；活着的持有者一直等并说明在等谁；
 *           模拟器中途崩溃不算成功；超过 24.8 天的时长不会立刻到点；解包时放不下的链接直接报错，按真实链接走会离开包的链接被拒绝。
 * [POS]: test 的失败表述测试；不联网、不需要真工具链。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import * as api from '../src/api.mjs';
import { commandError, runCommand } from '../src/build/recipe.mjs';
import { createContext } from '../src/context.mjs';
import { withLock } from '../src/core/fsx.mjs';
import { longTimeout, run } from '../src/core/proc.mjs';
import { extractArchive } from '../src/store/extract.mjs';
import { FQBN, fakeContext } from './fake-platform.mjs';

const POSIX = process.platform !== 'win32';
const temp = async (t, name) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `iterb-${name}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
};
const ROOT_CAUSE = "blink.ino:3:8: error: 'Sensor' does not name a type";

test('a failed compile names its first error, keeps the whole output in details and writes it to a log file', async (t) => {
  const root = await temp(t, 'toolfail');
  const ctx = await fakeContext(root);
  const sketch = path.join(root, 'blink');
  await fs.mkdir(sketch);
  await fs.writeFile(path.join(sketch, 'blink.ino'), '// ITERB_NOISY_ERROR\nvoid setup() {}\nvoid loop() {}\n');
  const e = await api.build(ctx, { sketch, fqbn: FQBN, platformVersion: '1.0.0' }).then(() => null, (error) => error);
  assert.equal(e?.code, 'COMMAND_FAILED');
  assert.ok(e.message.includes(ROOT_CAUSE), e.message);
  assert.ok(e.details.firstError.includes(ROOT_CAUSE));
  assert.ok(e.details.stderr.length > 20_000 && e.details.stderr.includes(ROOT_CAUSE), 'the root cause is at the top of a long output');
  assert.equal(path.dirname(e.details.logPath), path.join(root, 'home', 'logs'));
  const log = await fs.readFile(e.details.logPath, 'utf8');
  assert.ok(log.includes(e.details.stderr) && log.includes(e.details.command));
});

test('a failure whose log cannot be written still carries the full output and says why there is no file', async (t) => {
  const root = await temp(t, 'nolog');
  const ctx = await fakeContext(root);
  await fs.writeFile(path.join(root, 'home', 'logs'), 'not a directory');
  const sketch = path.join(root, 'blink');
  await fs.mkdir(sketch);
  await fs.writeFile(path.join(sketch, 'blink.ino'), '// ITERB_BROKEN\nvoid setup() {}\nvoid loop() {}\n');
  await assert.rejects(api.build(ctx, { sketch, fqbn: FQBN, platformVersion: '1.0.0' }), (e) => (
    e.code === 'COMMAND_FAILED' && e.details.logPath === undefined && /EEXIST|ENOTDIR/.test(e.details.logError) && e.details.stderr.includes('setMode')));
});

test('the first error is found past warnings, in stdout (ninja) and in CMake wording; -Werror flags are not errors', () => {
  const of = (stdout, stderr) => commandError({ argv: ['cc'], line: 'cc' }, { code: 1, stdout, stderr }, 'x').details.firstError;
  assert.equal(of('', 'a.h:1:1: warning: old\nIn file included from b\na.c:2:2: fatal error: nope.h: No such file\na.c:9:9: error: later\n'), 'a.c:2:2: fatal error: nope.h: No such file');
  assert.equal(of('[1/9] CC a\nFAILED: a.o\n/bin/gcc -Werror=all -c a.c\na.c:4:1: error: bad\nninja: build stopped\n', ''), 'a.c:4:1: error: bad');
  assert.equal(of('-- ok\n', 'CMake Error at CMakeLists.txt:3 (include):\n  include could not find requested file:\n'), 'CMake Error at CMakeLists.txt:3 (include): include could not find requested file:');
  assert.equal(of('', 'a.o: in function `loop\':\na.c:3: undefined reference to `foo\'\ncollect2: error: ld returned 1 exit status\n'), "a.c:3: undefined reference to `foo'");
});

test('output beyond the memory limit is counted, not silently dropped', async () => {
  const r = await run(process.execPath, ['-e', 'process.stdout.write("x".repeat(300000))'], { maxBuffer: 1000 });
  assert.equal(r.stdout.length + r.droppedBytes, 300000);
});

test('a lock whose holder is alive is waited for, with a note naming the holder, until it is released', async (t) => {
  const root = await temp(t, 'lockwait');
  const lock = path.join(root, 'tool.lock');
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), id: 'x' }));
  const old = new Date(Date.now() - 5 * 60 * 60_000);
  await fs.utimes(lock, old, old);
  const notes = [];
  /* 等锁的“已过时长”按 Date.now 计：把钟拨快 3 小时，等价于持有者已经干了 3 小时 */
  const realNow = Date.now; const t0 = realNow();
  t.after(() => { Date.now = realNow; });
  const waiting = withLock(lock, async () => 'ran', { log: { info: (s) => notes.push(s) } });
  await new Promise((r) => setTimeout(r, 100));
  Date.now = () => realNow() + 3 * 60 * 60_000;
  await new Promise((r) => setTimeout(r, 600));
  Date.now = realNow;
  assert.ok(realNow() - t0 >= 600);
  await fs.rm(lock, { recursive: true });
  assert.equal(await waiting, 'ran');
  assert.match(notes[0], new RegExp(`process ${process.pid} on .*tool`));
  assert.ok(notes.length >= 2, 'the wait is reported again, not only once');
});

/* ---------------- 模拟器：node 脚本顶替 QEMU / Renode 可执行文件 ---------------- */
async function fakeExe(file, body) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
}

async function headlessQemu(t, body, durationMs = 1500) {
  const root = await temp(t, 'qemu');
  const { runQemu } = await import('../src/sim/engines/qemu.mjs');
  const { default: assets } = await import('../src/sim/engines/qemu-assets.json', { with: { type: 'json' } });
  const ctx = { env: { ITERB_HOME: path.join(root, 'home') }, log: { verbose() {}, step() {} } };
  await fakeExe(path.join(root, 'home', 'packages', 'espressif', 'tools', 'qemu-xtensa', assets.version, 'bin', 'qemu-system-xtensa'), body);
  const flashImage = path.join(root, 'flash.bin');
  await fs.writeFile(flashImage, 'x');
  return runQemu({ ctx, chip: 'esp32', flashImage, durationMs });
}

test('QEMU crashing after some serial output is a failure that carries the serial and the reason', { skip: !POSIX }, async (t) => {
  await assert.rejects(headlessQemu(t, 'process.stdout.write("boot ok\\n"); process.stderr.write("qemu: fatal error: illegal insn\\n" + "r".repeat(2000)); setTimeout(() => process.exit(3), 100);'),
    (e) => e.code === 'SIM_FAILED' && e.message.includes('illegal insn') && e.details.serial === 'boot ok\n' && e.details.stderr.length > 2000 && e.details.simulatedMs < 1500);
});

test('QEMU killed from outside is a failure too', { skip: !POSIX }, async (t) => {
  await assert.rejects(headlessQemu(t, 'process.stdout.write("boot ok\\n", () => process.kill(process.pid, "SIGSEGV"));'), (e) => e.code === 'SIM_FAILED' && e.message.includes('SIGSEGV'));
});

test('QEMU leaving on its own reports the time it really ran; a full run reports the asked duration', { skip: !POSIX }, async (t) => {
  const early = await headlessQemu(t, 'process.stdout.write("rst\\n"); setTimeout(() => process.exit(0), 50);', 20_000);
  assert.equal(early.stoppedBy, 'engine-exit');
  assert.ok(early.simulatedMs < 20_000);
  const full = await headlessQemu(t, 'process.stdout.write("run\\n"); setInterval(() => {}, 1000);', 400);
  assert.deepEqual(full, { serial: 'run\n', simulatedMs: 400 });
});

/* ---------------- 计时：setTimeout 装不下的时长（> 2^31-1 ms，约 24.8 天）会立刻触发 ---------------- */
const DAYS_30 = 30 * 24 * 60 * 60_000;

test('a time limit longer than one timer can hold does not fire at once', async () => {
  const r = await run(process.execPath, ['-e', 'setTimeout(() => process.stdout.write("done"), 200)'], { timeoutMs: DAYS_30 });
  assert.deepEqual([r.timedOut, r.code, r.stdout], [false, 0, 'done']);
});

test('a headless QEMU run longer than one timer can hold keeps running', { skip: !POSIX }, async (t) => {
  const r = await headlessQemu(t, 'process.stdout.write("rst\\n"); setTimeout(() => process.exit(0), 200);', DAYS_30);
  assert.deepEqual([r.serial, r.stoppedBy], ['rst\n', 'engine-exit']);
});

test('a serial monitor asked to listen longer than one timer can hold stays open', { skip: !POSIX }, async (t) => {
  const root = await temp(t, 'monitor');
  const { openMonitor } = await import('../src/device/monitor.mjs');
  const ctx = await createContext({ env: { ITERB_HOME: path.join(root, 'home'), ITERB_REUSE_ARDUINO: '0' }, quiet: true });
  /* 顶替官方 serial-monitor：应答协议，连上本机 TCP 后 200 ms 送一行 */
  await fakeExe(path.join(root, 'home', 'packages', 'builtin', 'tools', 'serial-monitor', '0.15.0', 'serial-monitor'), `
    const net = require('node:net');
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const [cmd, address] = line.split(' ');
      if (cmd === 'QUIT') process.exit(0);
      if (cmd === 'OPEN') { const [host, port] = address.split(':'); const s = net.connect(Number(port), host, () => setTimeout(() => s.write('hello\\n'), 200)); }
      console.log(JSON.stringify({ eventType: cmd.toLowerCase(), message: 'OK' }));
    });`);
  const r = await openMonitor(ctx, { port: '/dev/ttyFAKE', timeout: '43200m', until: 'hello' });
  assert.deepEqual([r.reason, r.output], ['matched', 'hello\n']);
});

test('longTimeout fires once after the whole time and can be cancelled in any segment', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fired = [];
  longTimeout(() => fired.push('full'), DAYS_30);
  const cancel = longTimeout(() => fired.push('cancelled'), DAYS_30);
  t.mock.timers.tick(2 ** 31 - 1);
  cancel();
  t.mock.timers.tick(DAYS_30 - 2 ** 31);
  assert.deepEqual(fired, [], 'one millisecond early');
  t.mock.timers.tick(1);
  assert.deepEqual(fired, ['full']);
  t.mock.timers.tick(DAYS_30);
  assert.deepEqual(fired, ['full']);
});

/* ---------------- 解包：放不下的链接 ---------------- */
function entry(name, { type = '0', link = '', body = '' } = {}) {
  const h = Buffer.alloc(512); const data = Buffer.from(body);
  h.write(name, 0); h.write('0000644', 100); h.write('0000000', 108); h.write('0000000', 116);
  h.write(data.length.toString(8).padStart(11, '0'), 124); h.write('00000000000', 136);
  h.write(type, 156); h.write(link, 157); h.write('ustar', 257); h.write('00', 263); h.fill(' ', 148, 156);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
async function unpack(t, entries) {
  const root = await temp(t, 'links'); const archive = path.join(root, 'a.tar.gz'); const dest = path.join(root, 'out');
  await fs.writeFile(archive, zlib.gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])));
  await extractArchive(archive, dest);
  return dest;
}

test('an archive whose hard link has no source fails to extract instead of leaving the file out', async (t) => {
  await assert.rejects(unpack(t, [entry('p/a.txt', { body: 'a' }), entry('p/b.txt', { type: '1', link: 'p/gone.txt' })]), (e) => e.code === 'EXTRACT_FAILED' && e.message.includes('gone.txt'));
});

test('when links cannot be created they are copied in any order; a copy that fails is an error', async (t) => {
  const chain = [entry('p/first', { type: '2', link: 'second' }), entry('p/second', { type: '2', link: 'real' }), entry('p/real', { body: 'data' }), entry('p/dangling', { type: '2', link: 'nowhere' })];
  t.mock.method(fs, 'symlink', async () => { throw Object.assign(new Error('EPERM: no symlink right'), { code: 'EPERM' }); });
  const dest = await unpack(t, chain);
  assert.equal(await fs.readFile(path.join(dest, 'first'), 'utf8'), 'data');
  t.mock.method(fs, 'cp', async () => { throw Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' }); });
  await assert.rejects(unpack(t, chain), (e) => e.code === 'EXTRACT_FAILED' && /EPERM.*ENOSPC/.test(e.message));
});

/* 每条都让单个链接按文字看都在包里，按磁盘上的真实链接走才出去 */
const outside = (dest) => fs.readdir(path.dirname(dest)).then((names) => names.filter((n) => n !== 'a.tar.gz').sort());
async function rejectsUnsafe(t, entries) {
  let root;
  const attempt = async (tt) => { root = await temp(tt, 'unsafe'); const archive = path.join(root, 'a.tar.gz'); await fs.writeFile(archive, zlib.gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]))); return extractArchive(archive, path.join(root, 'out')); };
  await assert.rejects(attempt(t), { code: 'ARCHIVE_UNSAFE' });
  assert.deepEqual(await outside(path.join(root, 'out')), [], 'nothing is left or written next to the destination');
}

test('a link chain that leaves the archive through earlier links is rejected before anything is written outside', { skip: !POSIX }, async (t) => {
  await rejectsUnsafe(t, [
    entry('d/file', { body: 'payload' }), entry('other', { body: 'x' }),
    entry('d/up', { type: '2', link: '..' }), entry('d/up/esc', { type: '2', link: '..' }), entry('d/up/esc/pwned', { type: '1', link: 'd/file' }),
  ]);
});

test('a link that is inside the archive but outside the stripped root folder is rejected', { skip: !POSIX }, async (t) => {
  await rejectsUnsafe(t, [entry('pkg/file', { body: 'x' }), entry('pkg/parent', { type: '2', link: '..' })]);
});

test('a link redirected outside by a later link is rejected, also before a copy would read through it', { skip: !POSIX }, async (t) => {
  const redirected = [entry('s/file', { body: 'x' }), entry('other', { body: 'x' }), entry('s/l', { type: '2', link: 'x/../..' }), entry('s/x', { type: '2', link: '.' })];
  await rejectsUnsafe(t, redirected);
  const symlink = fs.symlink; let copied = false;
  t.mock.method(fs, 'symlink', async (target, at) => { if (at.endsWith('copy')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return symlink(target, at); });
  t.mock.method(fs, 'cp', async () => { copied = true; });
  await rejectsUnsafe(t, [...redirected, entry('copy', { type: '2', link: 's' })]);
  assert.equal(copied, false, 'the copy never starts');
});

test('a bz2 archive, unpacked by the system tar, gets the same link check', { skip: !POSIX }, async (t) => {
  const root = await temp(t, 'bz2'); const archive = path.join(root, 'a.tar.bz2');
  await fs.mkdir(path.join(root, 'src/pkg'), { recursive: true });
  await fs.symlink('../../etc', path.join(root, 'src/pkg/escape'));
  const packed = await run('tar', ['-cjf', archive, '-C', path.join(root, 'src'), 'pkg']);
  if (packed.code !== 0) { t.skip('system tar has no bzip2'); return; }
  await assert.rejects(extractArchive(archive, path.join(root, 'out')), { code: 'ARCHIVE_UNSAFE' });
});

test('links through other links inside the archive still work, also when the store path itself is a link', { skip: !POSIX }, async (t) => {
  const root = await temp(t, 'inside'); const archive = path.join(root, 'a.tar.gz');
  await fs.mkdir(path.join(root, 'real')); await fs.symlink('real', path.join(root, 'store'));
  await fs.writeFile(archive, zlib.gzipSync(Buffer.concat([
    entry('p/lib/v1/tool', { body: 'tool' }), entry('p/lib/current', { type: '2', link: 'v1' }), entry('p/bin/tool', { type: '2', link: '../lib/current/tool' }),
    entry('p/lib/current/alias', { type: '1', link: 'p/lib/v1/tool' }), entry('p/dangling', { type: '2', link: 'nowhere/x' }), Buffer.alloc(1024),
  ])));
  const dest = path.join(root, 'store', 'out');
  await extractArchive(archive, dest);
  assert.equal(await fs.readFile(path.join(dest, 'bin/tool'), 'utf8'), 'tool');
  assert.equal(await fs.readFile(path.join(dest, 'lib/v1/alias'), 'utf8'), 'tool');
  assert.equal(await fs.readlink(path.join(dest, 'dangling')), 'nowhere/x');
});

test('a compile has no time limit: a day on the clock does not kill it, the caller\'s signal does', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = (code) => ({ key: 'recipe.c.o.pattern', line: 'slow', argv: [process.execPath, '-e', code] });
  const done = runCommand(slow('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); process.stdout.write("built")'));
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(24 * 60 * 60_000);
  assert.equal((await done).stdout, 'built');
  const ac = new AbortController();
  const cancelled = runCommand(slow('setInterval(() => {}, 1000)'), { signal: ac.signal });
  await new Promise((r) => setImmediate(r));
  ac.abort();
  await assert.rejects(cancelled, (e) => e.code === 'COMMAND_FAILED');
});
