/**
 * [INPUT]: 依赖 src/runtime-info.mjs、包入口、CLI 与临时运行树；仅本地文件，不安装 SDK、不联网。
 * [OUTPUT]: runtimeInfo 身份合同、无配置副作用、路径/缓存无关、源码/元数据原始字节敏感、摘要序列规则、链接与读取失败回归。
 * [POS]: test 的运行身份契约；桌面宿主按这份身份核对实际加载的引擎，不按版本号猜测。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runtimeInfo } from '../src/runtime-info.mjs';
import * as api from '../src/index.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-runtime-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of ['package.json', 'src', 'bin']) await fs.cp(path.join(ROOT, name), path.join(root, name), { recursive: true });
  return root;
}

test('runtimeInfo reports the package identity and a sha256 runtime digest', async () => {
  const info = await runtimeInfo();
  assert.equal(info.schema, 'iterb.runtime/1');
  assert.equal(info.apiVersion, 1);
  assert.deepEqual(info.package, { name: '@iterx/builder', version: pkg.version });
  assert.equal(info.implementation.algorithm, 'sha256');
  assert.equal(info.implementation.scope, 'package-runtime/v1');
  assert.match(info.implementation.digest, /^[0-9a-f]{64}$/);
  for (const feature of ['build.lockedLibraries', 'home.windowsAscii', 'simulation.artifact', 'simulation.capabilities.v1', 'simulation.deepSleep', 'simulation.lightSleep', 'simulation.restarts', 'simulation.seed', 'signal.abort']) assert.ok(info.features.includes(feature));
});

test('runtimeInfo digest is stable for the same tree and exported from the package entry', async () => {
  const [a, b] = await Promise.all([runtimeInfo(), api.runtimeInfo()]);
  assert.equal(a.implementation.digest, b.implementation.digest);
});

test('iterb runtime-info --json needs no context and prints one envelope without side effects', async (t) => {
  const root = await fixture(t);
  const home = path.join(root, 'user-home');
  await fs.mkdir(home);
  await fs.writeFile(path.join(home, 'config.json'), '{broken');
  const r = spawnSync(process.execPath, [path.join(root, 'bin/iterb.mjs'), 'runtime-info', '--json'], {
    encoding: 'utf8', env: { ...process.env, ITERB_HOME: home, ITERB_NO_PROXY_REEXEC: '1' },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, '');
  const envelope = JSON.parse(r.stdout);
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.data, await api.runtimeInfo());
  assert.deepEqual(await fs.readdir(home), ['config.json']);
});

test('identity ignores checkout location and excluded caches but detects raw runtime and metadata changes', async (t) => {
  assert.equal(typeof api.runtimeInfo, 'function');
  const root = await fixture(t);
  const { runtimeInfo } = await import(pathToFileURL(path.join(root, 'src/runtime-info.mjs')));
  const before = await runtimeInfo();
  assert.deepEqual(before, await api.runtimeInfo());
  for (const dir of ['.git', 'node_modules', 'cache', 'src/.git', 'src/node_modules']) {
    await fs.mkdir(path.join(root, dir), { recursive: true });
    await fs.writeFile(path.join(root, dir, 'noise'), 'ignored');
  }
  await fs.writeFile(path.join(root, 'src/AGENTS.md'), '# ignored agent guide\n');
  await fs.writeFile(path.join(root, 'src/CLAUDE.md'), '# ignored claude pointer\n');
  assert.deepEqual(await runtimeInfo(), before);
  await fs.appendFile(path.join(root, 'src/index.mjs'), '\r\n// same package version, different implementation\r\n');
  const changed = await runtimeInfo();
  assert.deepEqual(changed.package, before.package);
  assert.notEqual(changed.implementation.digest, before.implementation.digest);
  await fs.appendFile(path.join(root, 'package.json'), '\n');
  assert.notEqual((await runtimeInfo()).implementation.digest, changed.implementation.digest);
});

test('runtime identity refuses linked runtime directories instead of silently omitting executable files', async (t) => {
  assert.equal(typeof api.runtimeInfo, 'function');
  const root = await fixture(t);
  const { runtimeInfo } = await import(pathToFileURL(path.join(root, 'src/runtime-info.mjs')));
  const external = path.join(root, 'external');
  await fs.mkdir(external);
  await fs.writeFile(path.join(external, 'execute.mjs'), 'export const changed = true;');
  const link = path.join(root, 'src/linked');
  await fs.symlink(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(runtimeInfo(), { code: 'RUNTIME_IDENTITY_UNSUPPORTED' });
  await fs.unlink(link);
  await fs.rename(path.join(root, 'bin'), path.join(root, 'saved-bin'));
  await assert.rejects(runtimeInfo(), { code: 'RUNTIME_IDENTITY_READ_FAILED' });
});

test('package-runtime/v1 uses lexical slash paths, NUL separators and raw bytes; malformed metadata fails', async (t) => {
  const root = await fixture(t);
  const { runtimeInfo } = await import(pathToFileURL(path.join(root, 'src/runtime-info.mjs')));
  for (const name of ['src', 'bin']) {
    await fs.rm(path.join(root, name), { recursive: true });
    await fs.mkdir(path.join(root, name));
  }
  const metadata = '{"name":"@iterx/builder","version":"0.2.1"}\n';
  await fs.writeFile(path.join(root, 'package.json'), metadata);
  await fs.mkdir(path.join(root, 'src/a'));
  await fs.writeFile(path.join(root, 'src/a/z'), Buffer.from([0, 255]));
  await fs.writeFile(path.join(root, 'src/Z'), '\r\n');
  await fs.writeFile(path.join(root, 'bin/iterb'), 'run');
  const expected = createHash('sha256').update(Buffer.concat([
    Buffer.from(`bin/iterb\0run\0package.json\0${metadata}\0src/Z\0\r\n\0src/a/z\0`),
    Buffer.from([0, 255, 0]),
  ])).digest('hex');
  assert.equal((await runtimeInfo()).implementation.digest, expected);
  for (const invalid of ['{broken', '{"name":"other","version":"0.2.1"}', '{"name":"@iterx/builder"}']) {
    await fs.writeFile(path.join(root, 'package.json'), invalid);
    await assert.rejects(runtimeInfo(), { code: 'RUNTIME_IDENTITY_READ_FAILED' });
  }
});
