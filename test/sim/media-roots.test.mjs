/**
 * [INPUT]: 依赖 src/sim/world 的 loadCircuit/createWorld/McuPort 与 media 的 mediaRootsOf/mediaFile，src/sim/index 的 simulate/simulateCmake；在临时目录里建文件、目录 junction 与文件符号链接；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归：场景文件参数（vc0706 frame 的 file）只能读宿主 mediaRoots 之内的文件——根内相对 / 绝对路径可读（内容在调度前读出），
 *           .. 逃逸、根外绝对路径、指向根外的 junction 与符号链接、UNC 路径、没配置根目录都以 SIM_CIRCUIT_INVALID 拒绝（电路刺激与运行中 send 一样），内联 data 不受影响；
 *           mediaRoots 本身不合法时 simulate / simulateCmake 在构建前报 USAGE。
 * [POS]: test/sim 的宿主文件边界证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { simulate, simulateCmake } from '../../src/sim/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { mediaFile, mediaRootsOf } from '../../src/sim/world/media.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

/* 布局：<tmp>/root（授权）里有 frame.jpg 与 sub/inner.jpg；<tmp>/outside（未授权）里有 secret.jpg */
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'iterb-media-'));
const root = path.join(base, 'root'); const outside = path.join(base, 'outside');
fs.mkdirSync(path.join(root, 'sub'), { recursive: true }); fs.mkdirSync(outside);
fs.writeFileSync(path.join(root, 'frame.jpg'), 'INSIDE');
fs.writeFileSync(path.join(root, 'sub', 'inner.jpg'), 'INNER');
fs.writeFileSync(path.join(outside, 'secret.jpg'), 'SECRET');
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const CAM = [{ id: 'c', type: 'vc0706', pins: { tx: 'T', rx: 'R' } }];
const frame = (file) => ({ device: 'c', action: 'frame', file });

function bench() {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'uart'], resolve: (n) => n, hw, buses: { uart: 1 } });
  port.powered = true;
  return port;
}
async function world(mediaRoots) {
  const w = createWorld({ circuit: await loadCircuit({ devices: CAM }, { mediaRoots }), port: bench(), onEvent: () => {} });
  return { w, frameBytes: () => w.report().c.state.frameBytes };
}

/* 同一条规则在定时刺激（电路加载）与运行中注入（send）两处都生效 */
const rejected = (pattern) => (e) => e.code === 'SIM_CIRCUIT_INVALID' && /^device "c" \(vc0706\) action "frame": "file" /.test(e.message) && pattern.test(e.message);
async function rejectsBoth(file, pattern, mediaRoots = [root]) {
  await assert.rejects(loadCircuit({ devices: CAM, stimuli: [frame(file)] }, { mediaRoots }), rejected(pattern), `circuit stimulus ${file}`);
  const { w, frameBytes } = await world(mediaRoots);
  assert.throws(() => w.send(frame(file)), rejected(pattern), `runtime send ${file}`);
  w.pump();
  assert.equal(frameBytes(), 0, 'a rejected file never reaches the camera');
}

test('a file inside the media root is read before dispatch, relative or absolute', async () => {
  const { w, frameBytes } = await world([root]);
  w.send(frame('frame.jpg')); w.pump();
  assert.equal(frameBytes(), 'INSIDE'.length);
  w.send(frame(path.join(root, 'sub', 'inner.jpg'))); w.pump();
  assert.equal(frameBytes(), 'INNER'.length);
  w.send(frame('sub/../frame.jpg')); w.pump();
  assert.equal(frameBytes(), 'INSIDE'.length, 'a .. that stays inside the root is fine');
  /* 定时刺激在加载电路时就读出内容：之后改动文件不影响已排好的刺激 */
  const c = await loadCircuit({ devices: CAM, stimuli: [frame('frame.jpg')] }, { mediaRoots: [root] });
  assert.equal(c.stimuli[0].files.file.toString(), 'INSIDE');
  /* 第二个根同样可读（绝对路径） */
  const two = await world([root, outside]);
  two.w.send(frame(path.join(outside, 'secret.jpg'))); two.w.pump();
  assert.equal(two.frameBytes(), 'SECRET'.length);
});

test('no media root configured: every file argument is rejected, inline data still works', async () => {
  await rejectsBoth('frame.jpg', /no media root is configured/, null);
  await rejectsBoth(path.join(root, 'frame.jpg'), /no media root is configured/, null);
  const { w, frameBytes } = await world(undefined);
  w.send({ device: 'c', action: 'frame', data: Buffer.from('JPEG').toString('base64') }); w.pump();
  assert.equal(frameBytes(), 4);
  assert.equal(mediaFile('frame.jpg', null).problem.startsWith('reading host files is not allowed'), true);
});

test('.. escapes and absolute paths outside the roots are rejected', async () => {
  await rejectsBoth('../outside/secret.jpg', /resolves to .*outside the media roots/);
  await rejectsBoth('sub/../../outside/secret.jpg', /outside the media roots/);
  await rejectsBoth(path.join(outside, 'secret.jpg'), /outside the media roots/);
  await rejectsBoth(path.join(root, '..', 'outside', 'secret.jpg'), /outside the media roots/);
  await rejectsBoth(root, /outside the media roots/, [root]);
  await rejectsBoth('sub', /is not a regular file/);
  await rejectsBoth('missing.jpg', /does not exist/);
});

test('UNC and device paths are rejected before touching the file system', async () => {
  for (const file of ['\\\\attacker.invalid\\share\\x.jpg', '//attacker.invalid/share/x.jpg', '\\\\?\\C:\\Windows\\win.ini', '\\\\.\\PhysicalDrive0']) {
    await rejectsBoth(file, /is a UNC or device path/);
  }
});

test('a directory junction or symlink inside the root that points outside is rejected', async () => {
  const link = path.join(root, 'escape');
  fs.symlinkSync(outside, link, 'junction'); // Windows: 目录 junction（不需要特权）；其余系统：目录符号链接
  try {
    await rejectsBoth('escape/secret.jpg', /resolves to .*secret\.jpg.*outside the media roots/);
    await rejectsBoth(path.join(link, 'secret.jpg'), /outside the media roots/);
  } finally { fs.rmSync(link, { force: true, recursive: false }); }
  assert.equal(fs.existsSync(path.join(outside, 'secret.jpg')), true, 'removing the link leaves its target alone');
});

test('a file symlink inside the root that points outside is rejected', async (t) => {
  const link = path.join(root, 'secret-link.jpg');
  try { fs.symlinkSync(path.join(outside, 'secret.jpg'), link, 'file'); } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') { t.skip(`this OS account cannot create file symlinks (${e.code}; Windows needs Developer Mode or SeCreateSymbolicLinkPrivilege)`); return; }
    throw e;
  }
  try {
    await rejectsBoth('secret-link.jpg', /outside the media roots/);
  } finally { fs.rmSync(link, { force: true }); }
});

test('a media root that is itself a link is judged by its real path', async () => {
  const alias = path.join(base, 'alias');
  fs.symlinkSync(root, alias, 'junction');
  try {
    const { w, frameBytes } = await world([alias]);
    w.send(frame('frame.jpg')); w.pump();
    assert.equal(frameBytes(), 'INSIDE'.length);
    assert.equal(mediaRootsOf([alias])[0], fs.realpathSync.native(root));
    await rejectsBoth('../outside/secret.jpg', /outside the media roots/, [alias]);
  } finally { fs.rmSync(alias, { force: true }); }
});

test('mediaRoots must be absolute existing local directories; simulate checks them before anything is built', async () => {
  const bad = [[], 'dir', [''], ['relative/dir'], [path.join(base, 'nope')], [path.join(root, 'frame.jpg')], ['\\\\server\\share'], [7]];
  for (const mediaRoots of bad) {
    const usage = (e) => e.code === 'USAGE' && e.exit === 2 && /^mediaRoots/.test(e.message) && Boolean(e.fix);
    assert.throws(() => mediaRootsOf(mediaRoots), usage, JSON.stringify(mediaRoots));
    await assert.rejects(loadCircuit({ devices: CAM }, { mediaRoots }), usage, `loadCircuit ${JSON.stringify(mediaRoots)}`);
    await assert.rejects(simulate({}, { sketch: '.', fqbn: 'arduino:avr:uno', mediaRoots }), usage, `simulate ${JSON.stringify(mediaRoots)}`);
    await assert.rejects(simulateCmake({}, { sketch: '.', mediaRoots }), usage, `simulateCmake ${JSON.stringify(mediaRoots)}`);
  }
  assert.equal(mediaRootsOf(undefined), null);
});
