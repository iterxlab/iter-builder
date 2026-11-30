/**
 * [INPUT]: 依赖 sim/index 的 reuseArtifact、core/fsx 的 sha256File，临时目录里的假 sketch 与假产物。
 * [OUTPUT]: 仿真产物复用的回归：源码、产物文件、板卡、sketch、接线方式任何一项对不上都拒绝（SIM_ARTIFACT_STALE），全部相符才放行。
 * [POS]: test/sim 的离线单元测试（不编译、不运行引擎）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { reuseArtifact } from '../../src/sim/index.mjs';
import { sha256File } from '../../src/core/fsx.mjs';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-artifact-'));
  const sketch = path.join(root, 'blink'); await fs.mkdir(sketch);
  await fs.writeFile(path.join(sketch, 'blink.ino'), 'void setup(){}\nvoid loop(){}\n');
  await fs.writeFile(path.join(sketch, 'util.h'), '#pragma once\n');
  const build = path.join(root, 'build'); await fs.mkdir(build);
  const elf = path.join(build, 'blink.ino.elf'); await fs.writeFile(elf, 'ELF');
  const bin = path.join(build, 'blink.ino.merged.bin'); await fs.writeFile(bin, 'BIN');
  const sources = ['blink.ino', 'util.h'].map(async (n) => `${n}:${await sha256File(path.join(sketch, n))}`);
  const artifact = {
    schema: 'iterb-sim-artifact/1', sketch, requestedFqbn: 'esp32:esp32:esp32s3', fqbn: 'esp32:esp32:esp32s3', wired: true, buildDir: build,
    platform: { id: 'esp32:esp32', version: '3.3.11' },
    artifacts: [{ name: 'blink.ino.elf', path: elf, sha256: await sha256File(elf) }, { name: 'blink.ino.merged.bin', path: bin, sha256: await sha256File(bin) }],
    sources: createHash('sha256').update((await Promise.all(sources)).join('\n')).digest('hex'),
  };
  return { root, sketch, elf, artifact };
}

const stale = (fn) => assert.rejects(fn, (e) => e.code === 'SIM_ARTIFACT_STALE');

test('a matching artifact is reused: run facts come from the artifact, nothing is rebuilt', async () => {
  const { artifact, sketch } = await fixture();
  const r = await reuseArtifact(artifact, { sketch, fqbn: 'esp32:esp32:esp32s3' }, true);
  assert.equal(r.buildDir, artifact.buildDir);
  assert.deepEqual(r.artifacts.map((a) => a.name), ['blink.ino.elf', 'blink.ino.merged.bin']);
});

test('a linked checkout reuses its simulation artifact until the link targets another sketch', async (t) => {
  const { artifact, root, sketch } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const alias = path.join(root, 'workspace');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(sketch, alias, type);
  const reused = await reuseArtifact(artifact, { sketch: alias }, true);
  assert.equal(reused.buildDir, artifact.buildDir);

  const other = path.join(root, 'copy');
  await fs.cp(sketch, other, { recursive: true });
  await fs.unlink(alias);
  await fs.symlink(other, alias, type);
  await stale(() => reuseArtifact(artifact, { sketch: alias }, true));
});

test('editing any sketch source makes the artifact stale', async () => {
  const { artifact, sketch } = await fixture();
  await fs.appendFile(path.join(sketch, 'util.h'), '// edited\n');
  await stale(() => reuseArtifact(artifact, { sketch }, true));
});

test('adding a source file to the sketch makes the artifact stale', async () => {
  const { artifact, sketch } = await fixture();
  await fs.writeFile(path.join(sketch, 'extra.cpp'), 'int x;\n');
  await stale(() => reuseArtifact(artifact, { sketch }, true));
});

test('a rewritten or missing build output makes the artifact stale', async () => {
  const { artifact, sketch, elf } = await fixture();
  await fs.writeFile(elf, 'OTHER');
  await stale(() => reuseArtifact(artifact, { sketch }, true));
  await fs.rm(elf);
  await stale(() => reuseArtifact(artifact, { sketch }, true));
});

test('another board, another sketch, the wrong wiring or an unknown schema is refused', async () => {
  const { artifact, sketch, root } = await fixture();
  await stale(() => reuseArtifact(artifact, { sketch, fqbn: 'esp32:esp32:esp32c3' }, true));
  await stale(() => reuseArtifact(artifact, { sketch: path.join(root, 'other') }, true));
  await stale(() => reuseArtifact(artifact, { sketch }, false));
  await stale(() => reuseArtifact({ ...artifact, schema: 'v0' }, { sketch }, true));
});
