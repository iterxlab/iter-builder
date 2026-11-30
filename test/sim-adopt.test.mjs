/**
 * [INPUT]: 依赖 ./fake-platform 的离线假平台、src/build/index.mjs 的 build/buildIdentity、src/build/objcache.mjs 的 DEP_SETTLE_MS、
 *          src/sim/index.mjs 的 prepareSimulation/simulationBuildPlan/reuseArtifact。
 * [OUTPUT]: 仿真构建采用设备构建的离线回归：同一份源码暂存在另一个 sketch 目录时 prepareSimulation({deviceBuild}) 直接采用（没有任何编译单元、
 *           产物指向设备构建目录且能通过 reuseArtifact 核对）；源码、属性、可变库目录内容、产物文件任何一项不同都不采用而照常构建，并如实列出不同项；
 *           没有构建身份的旧结果不采用；构建身份不随构建目录与 sketch 位置变化、随源码、请求与实际工具目录变化；simulationBuildPlan 只在仿真构建就是设备构建时给 sameAsDevice；
 *           额外编译单元（固件替身）排在 sketch 之前链接，sketch 与库的目标文件保持设备构建里的先后与相邻；
 *           按需链接单元（onDemandSources）经平台 recipe.ar.pattern 归档进 extras/on-demand.a、排在全部目标文件之后，不直接链接，无改动重编不重归档、链接戳照常命中，身份只在有按需单元时带上它。
 * [POS]: test 的“仿真不重复编译设备版”合同测试（HOST_CONTRACT §4.2）；桌面验收据此在 AVR / RP2040 上省掉第二次编译。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build, buildIdentity } from '../src/build/index.mjs';
import { DEP_SETTLE_MS } from '../src/build/objcache.mjs';
import { prepareSimulation, reuseArtifact, simulationBuildPlan } from '../src/sim/index.mjs';
import { FQBN, fakeContext } from './fake-platform.mjs';

const settle = () => new Promise((r) => setTimeout(r, DEP_SETTLE_MS + 150));
const CODE = '#include <Bar.h>\nvoid setup() {}\nvoid loop() {}\n';

async function writeSketch(dir, body) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${path.basename(dir)}.ino`), body);
}

/* 设备 sketch 与仿真 sketch 同名（main）、不同目录（桌面端编译与仿真各自暂存），外加一个调用方给的可变库根（--library） */
async function world() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-adopt-'));
  const events = [];
  const ctx = await fakeContext(root, (e) => events.push(e));
  const userLibs = path.join(root, 'userlibs');
  await fs.mkdir(path.join(userLibs, 'Bar', 'src'), { recursive: true });
  await fs.writeFile(path.join(userLibs, 'Bar', 'library.properties'), 'name=Bar\nversion=1.0.0\narchitectures=*\n');
  await fs.writeFile(path.join(userLibs, 'Bar', 'src', 'Bar.h'), '#pragma once\n');
  await fs.writeFile(path.join(userLibs, 'Bar', 'src', 'Bar.cpp'), 'int bar;\n');
  const device = path.join(root, 'compile', 'main');
  const sim = path.join(root, 'sim', 'main');
  await writeSketch(device, CODE);
  await writeSketch(sim, CODE);
  await settle();
  const common = { fqbn: FQBN, platformVersion: '1.0.0', libraries: [userLibs] };
  const deviceBuild = await build(ctx, { ...common, sketch: device, buildDir: path.join(root, 'builds', 'device') });
  events.length = 0;
  const prepare = (extra = {}) => prepareSimulation(ctx, { ...common, sketch: sim, buildDir: path.join(root, 'builds', 'sim'), wired: false, deviceBuild, ...extra });
  return { root, ctx, events, common, device, sim, userLibs, deviceBuild, prepare };
}

const unitsSeen = (events) => events.filter((e) => e.type === 'units').reduce((n, e) => n + e.compiled + e.restored + e.upToDate, 0);

test('the simulation build adopts a device build with the same identity: no compile, artifacts in the device build dir, reusable', async () => {
  const w = await world();
  assert.equal(w.deviceBuild.identity.schema, 'iterb-build-identity/1');
  const artifact = await w.prepare();
  assert.deepEqual(artifact.deviceBuild, { adopted: true, identity: w.deviceBuild.identity.firmware });
  assert.equal(artifact.buildDir, w.deviceBuild.buildDir);
  assert.equal(artifact.sketch, await fs.realpath(w.sim));
  assert.deepEqual(artifact.artifacts.map((a) => a.sha256), w.deviceBuild.artifacts.map((a) => a.sha256));
  assert.equal(unitsSeen(w.events), 0, 'no compile units for the simulation');
  assert.deepEqual(w.events.filter((e) => e.type === 'phase').map((e) => [e.variant, e.phase, e.label]), [['sim', 'done', 'device build reused']]);
  await assert.rejects(fs.stat(path.join(w.root, 'builds', 'sim')), { code: 'ENOENT' });
  const reused = await reuseArtifact(artifact, { sketch: w.sim }, false);
  assert.equal(reused.buildDir, w.deviceBuild.buildDir);
});

test('any difference in the build identity means no adoption: the simulation builds and says what differed', async () => {
  const w = await world();
  const built = await w.prepare({ properties: ['build.extra_flags=-DSIM'] });
  assert.deepEqual(built.deviceBuild, { adopted: false, differs: ['recipe'] });
  assert.notEqual(built.buildDir, w.deviceBuild.buildDir);
  assert.ok(w.events.some((e) => e.type === 'phase' && e.variant === 'sim' && e.phase === 'link'));

  await fs.writeFile(path.join(w.sim, 'main.ino'), CODE.replace('loop() {}', 'loop() { }'));
  assert.deepEqual((await w.prepare()).deviceBuild, { adopted: false, differs: ['sketch'] });
  await fs.writeFile(path.join(w.sim, 'main.ino'), CODE);

  /* 可变库目录（不是平台、库存储或 sketch 里的）被改动：库候选身份变了 */
  await fs.writeFile(path.join(w.userLibs, 'Bar', 'src', 'Bar.cpp'), 'int bar = 1;\n');
  assert.deepEqual((await w.prepare()).deviceBuild, { adopted: false, differs: ['libraries'] });
});

test('a device build whose artifacts were rewritten, or that carries no identity, is not adopted', async () => {
  const w = await world();
  const hex = w.deviceBuild.artifacts.find((a) => a.name.endsWith('.hex'));
  await fs.writeFile(hex.path, 'rewritten by another build');
  assert.deepEqual((await w.prepare()).deviceBuild, { adopted: false, differs: ['artifacts'] });
  const { identity, ...old } = w.deviceBuild;
  assert.ok(identity);
  const artifact = await prepareSimulation(w.ctx, { ...w.common, sketch: w.sim, buildDir: path.join(w.root, 'builds', 'sim2'), wired: false, deviceBuild: old });
  assert.deepEqual(artifact.deviceBuild, { adopted: false, differs: ['identity'] });
});

test('build identity ignores where the sketch and the build dir are, follows the sources and the request', async () => {
  const w = await world();
  const req = { ...w.common, sketch: w.sim };
  const here = await buildIdentity(w.ctx, { ...req, buildDir: path.join(w.root, 'elsewhere') });
  assert.equal(here.firmware, w.deviceBuild.identity.firmware);
  assert.equal(here.data, null);
  const props = await buildIdentity(w.ctx, { ...req, properties: ['build.extra_flags=-DX'] });
  assert.notEqual(props.parts.recipe, here.parts.recipe);
  assert.equal(props.parts.sketch, here.parts.sketch);
  const locked = await buildIdentity(w.ctx, { ...req, lockedLibraries: ['Bar@1.0.0'] });
  assert.notEqual(locked.parts.libraries, here.parts.libraries);
  await fs.writeFile(path.join(w.sim, 'extra.h'), '#pragma once\n');
  assert.notEqual((await buildIdentity(w.ctx, req)).parts.sketch, here.parts.sketch);
});

test('simulation rejects a device build when only the installed tool real path changed', { skip: process.platform !== 'win32' }, async (t) => {
  const w = await world();
  t.after(() => fs.rm(w.root, { recursive: true, force: true }));
  if (/[^\x00-\x7f]/.test(await fs.realpath(w.root))) return t.skip('requires an ASCII real tool directory');
  const logical = path.join(w.root, 'home', 'packages', 'fake', 'tools', 'cc', '1');
  const target = path.join(w.root, 'relocated-tool');
  await fs.rename(logical, target);
  await fs.symlink(target, logical, 'junction');
  // The same version and bytes now produce different compiler/SDK path arguments.
  const artifact = await w.prepare();
  assert.deepEqual(artifact.deviceBuild, { adopted: false, differs: ['recipe'] });
});

test('simulationBuildPlan: same as the device build only without shim sources/properties and with an unchanged FQBN', async () => {
  const ctx = { log: { info() {} } };
  assert.deepEqual(await simulationBuildPlan(ctx, { fqbn: 'arduino:avr:uno', wired: true }), { fqbn: 'arduino:avr:uno', wired: true, sameAsDevice: true });
  assert.deepEqual(await simulationBuildPlan(ctx, { fqbn: 'rp2040:rp2040:rpipico', wired: false }), { fqbn: 'rp2040:rp2040:rpipico', wired: false, sameAsDevice: true });
  assert.deepEqual(await simulationBuildPlan(ctx, { fqbn: 'rp2040:rp2040:rpipico', wired: true }), { fqbn: 'rp2040:rp2040:rpipico', wired: true, sameAsDevice: false });
});

/* 固件替身（extraSources）排在 sketch 之前链接：数据段按链接顺序排布，替身夹在 sketch 与库之间时，库里越界读写碰到的就是替身的变量而不是设备构建里的那个
 * （ESP32Servo 3.2.1 的 timerCount[-1] 读到替身的互斥量指针，attach 空转约 10 亿次，而同一固件在设备构建里读到的是 sketch 自己的变量）。
 * 排在最前面，sketch 与库的目标文件之间的先后与相邻关系和设备构建完全相同 */
test('extra sources (the firmware shim) link ahead of the sketch, so sketch and library objects keep the order and adjacency of the device build', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-linkorder-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const events = [];
  const ctx = await fakeContext(root, (e) => events.push(e), { verbose: true });
  const userLibs = path.join(root, 'userlibs');
  await fs.mkdir(path.join(userLibs, 'Bar', 'src'), { recursive: true });
  await fs.writeFile(path.join(userLibs, 'Bar', 'library.properties'), 'name=Bar\nversion=1.0.0\narchitectures=*\n');
  await fs.writeFile(path.join(userLibs, 'Bar', 'src', 'Bar.h'), '#pragma once\n');
  await fs.writeFile(path.join(userLibs, 'Bar', 'src', 'Bar.cpp'), 'int bar;\n');
  const sketch = path.join(root, 'main');
  await writeSketch(sketch, CODE);
  const shim = path.join(root, 'shim', 'shim.cpp');
  await fs.mkdir(path.dirname(shim), { recursive: true });
  await fs.writeFile(shim, 'int shim;\n');
  await settle();
  const linkOrder = async (extraSources, buildDir) => {
    events.length = 0;
    await build(ctx, { fqbn: FQBN, platformVersion: '1.0.0', libraries: [userLibs], sketch, buildDir: path.join(root, 'builds', buildDir), extraSources });
    const link = events.filter((e) => e.type === 'verbose' && / link -o /.test(e.message));
    assert.equal(link.length, 1, 'one link command');
    return [...link[0].message.matchAll(/"([^"]+\.o)"/g)].map((m) => path.basename(m[1]));
  };
  const device = await linkOrder(undefined, 'device');
  assert.deepEqual(device, ['main.ino.cpp.o', 'Bar.cpp.o']);
  assert.deepEqual(await linkOrder([shim], 'sim'), ['shim.cpp.o', ...device]);
});

/* 按需链接单元（onDemandSources）：用平台的 recipe.ar.pattern 归档进 extras/on-demand.a，排在全部目标文件之后链接（真链接器只在有强引用时取出成员，弱引用不取）；
 * 它本身不作为目标文件直接链接。成员没变就不重新归档，无改动的重编照常命中链接戳；身份只在有按需单元时才带上它 */
test('on-demand sources are archived with the platform recipe and linked after every object; an unchanged rebuild keeps the archive and skips the link', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-ondemand-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const events = [];
  const ctx = await fakeContext(root, (e) => events.push(e), { verbose: true });
  const sketch = path.join(root, 'main');
  await writeSketch(sketch, 'void setup() {}\nvoid loop() {}\n');
  const shim = path.join(root, 'shim', 'shim.cpp'); const lazy = path.join(root, 'shim', 'lazy.cpp');
  await fs.mkdir(path.dirname(shim), { recursive: true });
  await fs.writeFile(shim, 'int shim;\n');
  await fs.writeFile(lazy, 'int lazy;\n');
  await settle();
  const req = { fqbn: FQBN, platformVersion: '1.0.0', sketch, buildDir: path.join(root, 'builds', 'sim'), extraSources: [shim], onDemandSources: [lazy] };
  const first = await build(ctx, req);
  const link = events.filter((e) => e.type === 'verbose' && / link -o /.test(e.message));
  assert.equal(link.length, 1, 'one link command');
  const inputs = [...link[0].message.matchAll(/"([^"]+\.(?:o|a))"/g)].map((m) => path.basename(m[1]));
  assert.deepEqual(inputs, ['shim.cpp.o', 'main.ino.cpp.o', 'on-demand.a', 'core.a'], 'the archive after every object, the unit itself not linked directly');
  const archived = path.join(first.buildDir, 'extras', 'on-demand.a');
  assert.match(await fs.readFile(archived, 'utf8'), /int lazy;/, 'the unit went into the archive through recipe.ar.pattern');
  const { mtimeMs } = await fs.stat(archived);

  events.length = 0;
  const again = await build(ctx, req);
  assert.equal(again.compiled.linkSkipped, true, 'unchanged rebuild: link stamp hit');
  assert.equal(events.some((e) => e.type === 'phase' && e.phase === 'link'), false);
  assert.equal((await fs.stat(archived)).mtimeMs, mtimeMs, 'not archived again');

  const plain = await buildIdentity(ctx, { ...req, onDemandSources: undefined });
  assert.notEqual(again.identity.parts.recipe, plain.parts.recipe, 'the on-demand unit is part of the recipe identity');
  assert.equal((await buildIdentity(ctx, { ...req, onDemandSources: [] })).parts.recipe, plain.parts.recipe, 'no on-demand units: identity as before');
});
