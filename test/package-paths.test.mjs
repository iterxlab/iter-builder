/**
 * [INPUT]: Real directory junctions, offline fake platform archives, store and board resolution, commandKeyer.
 * [OUTPUT]: Installed package paths use safe Windows real paths consistently; install/cache ownership and Unicode aliases survive.
 * [POS]: Regression tests for native toolchain paths, including lazy tools and command/cache identity.
 * [PROTOCOL]: Update this header when changing this file, then check AGENTS.md.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createContext } from '../src/context.mjs';
import { dirs } from '../src/core/config.mjs';
import { ensureReferencedTools, resolveBoard } from '../src/arduino/context.mjs';
import { commandKeyer } from '../src/build/objcache.mjs';
import { recipeCommand } from '../src/build/recipe.mjs';
import { ensurePlatform, ensureTool, locateAnyTool, packageRoots, pendingPlatformArchive, pendingToolArchives, resolveTools } from '../src/store/install.mjs';
import { fixture, FQBN, INDEX_URL } from './fake-platform.mjs';

const dep = { packager: 'fake', name: 'cc', version: '1' };
const platformId = { vendor: 'fake', arch: 'fake', version: '1.0.0' };
const platformRel = path.join('fake', 'hardware', 'fake', '1.0.0');
const toolRel = path.join('fake', 'tools', 'cc', '1');

async function workspace(t, target = 'packages') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-package-path-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packages = path.join(root, target);
  const home = path.join(root, 'instance', 'runtime', 'iterb');
  await fs.mkdir(packages, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await fs.symlink(packages, path.join(home, 'packages'), process.platform === 'win32' ? 'junction' : 'dir');
  const ctx = await context(home);
  return { root, packages, home, ctx };
}

function context(home, reuse = {}) {
  return createContext({
    env: { ITERB_HOME: home, ITERB_INDEXES: INDEX_URL, ITERB_MIRROR: 'off', ITERB_REUSE_ARDUINO: '0', ...reuse },
    fetch: fixture(), onEvent() {},
  });
}

test('installed platform and lazy tools use safe native paths without moving instance state', async (t) => {
  const w = await workspace(t);
  const logical = path.join(w.home, 'packages');
  const real = await fs.realpath(w.packages);
  const native = process.platform === 'win32' && !/[^\x00-\x7f]/.test(real) ? real : logical;
  assert.deepEqual(packageRoots(w.ctx), [logical]);
  assert.equal((await pendingPlatformArchive(w.ctx, platformId)).length, 1);
  const platform = await ensurePlatform(w.ctx, platformId);
  assert.equal(platform.dir, path.join(native, platformRel));
  assert.equal((await resolveTools(w.ctx, platform))[0].dir, null, 'uninstalled tools remain lazy');
  assert.equal((await pendingToolArchives(w.ctx, [dep])).length, 1);

  const board = await resolveBoard(w.ctx, FQBN);
  assert.match(board.props.resolve('recipe.cpp.o.pattern'), /<<iterb-tool:/);
  await ensureReferencedTools(w.ctx, board, ['recipe.cpp.o.pattern']);
  const tool = path.join(native, toolRel);
  assert.equal(board.props.resolve('runtime.tools.cc.path'), tool);
  assert.equal(board.tools[0].dir, tool);
  assert.equal((await ensureTool(w.ctx, dep)).dir, tool);
  assert.equal((await ensureTool(w.ctx, dep)).reused, false);
  assert.equal((await locateAnyTool(w.ctx, 'cc')).dir, tool);
  assert.equal((await resolveTools(w.ctx, platform))[0].dir, tool);
  assert.deepEqual(await pendingToolArchives(w.ctx, [dep]), []);
  assert.deepEqual(await pendingPlatformArchive(w.ctx, platformId), []);
  assert.equal(board.props.resolve('runtime.platform.path'), path.join(native, platformRel));
  assert.equal(board.props.resolve('build.core.path'), path.join(native, platformRel, 'cores', 'arduino'));
  assert.equal(dirs(w.ctx.env).cache, path.join(w.home, 'cache'));
  assert.equal(dirs(w.ctx.env).downloads, path.join(w.home, 'downloads'));
  assert.ok(await fs.stat(path.join(logical, toolRel, 'iterb.json')));
  assert.ok(await fs.stat(path.join(w.home, 'indexes')));
});

test('Windows keeps the ASCII package alias when its real target contains Unicode', { skip: process.platform !== 'win32' }, async (t) => {
  const w = await workspace(t, '工具包');
  if (/[^\x00-\x7f]/.test(w.home)) return t.skip('requires an ASCII temporary directory for the host alias');
  const board = await resolveBoard(w.ctx, FQBN);
  await ensureReferencedTools(w.ctx, board, ['recipe.cpp.o.pattern']);
  const logical = path.join(w.home, 'packages');
  assert.equal(board.platform.dir, path.join(logical, platformRel));
  assert.equal(board.tools[0].dir, path.join(logical, toolRel));
  assert.equal((await ensureTool(w.ctx, dep)).dir, board.tools[0].dir);
  assert.equal((await locateAnyTool(w.ctx, 'cc')).dir, board.tools[0].dir);
  assert.doesNotMatch(board.props.resolve('recipe.cpp.o.pattern'), /工具包/);
});

test('Windows aliases and direct package roots produce the same command and cache identity', { skip: process.platform !== 'win32' }, async (t) => {
  const w = await workspace(t);
  if (/[^\x00-\x7f]/.test(await fs.realpath(w.packages))) return t.skip('requires an ASCII real package directory');
  const alias = await resolveBoard(w.ctx, FQBN);
  await ensureReferencedTools(w.ctx, alias, ['recipe.cpp.o.pattern']);
  const direct = await resolveBoard(await context(w.root), FQBN);
  const source = alias.props.resolve('build.core.path') + '/main.cpp';
  const command = (board) => recipeCommand(board.props, 'recipe.cpp.o.pattern', {
    source_file: source, object_file: path.join(w.root, 'main.o'), includes: '',
  });
  const a = command(alias), b = command(direct);
  assert.deepEqual(a, b, 'native argv and displayed command both use the same installed path');
  const keyer = (board) => commandKeyer({ identity: board.platform.dir, buildDir: w.root,
    immutableRoots: [board.platform.dir, ...board.tools.map((tool) => tool.dir)], env: {} });
  const currentKey = await keyer(alias).key(a, source);
  assert.ok(currentKey);
  assert.equal(currentKey, await keyer(direct).key(b, source));

  // The pre-fix alias can be embedded in __FILE__/DWARF. Never relabel its old object as a real-path object.
  const old = alias.props.clone();
  old.set('runtime.tools.cc.path', path.join(w.home, 'packages', toolRel));
  const oldCommand = command({ props: old });
  assert.notEqual(currentKey, await keyer(alias).key(oldCommand, source));
});

test('reused Arduino packages keep read-only ownership after path canonicalization', async (t) => {
  const w = await workspace(t);
  await ensureTool(w.ctx, dep);
  const other = await context(path.join(w.root, 'other'), { ITERB_REUSE_ARDUINO: '1', ARDUINO_DATA_DIR: w.home });
  const tool = await ensureTool(other, dep);
  assert.equal(tool.reused, true);
  assert.equal(tool.dir, (await ensureTool(w.ctx, dep)).dir);
  assert.equal(packageRoots(other)[0], path.join(w.root, 'other', 'packages'));
  await assert.rejects(fs.stat(packageRoots(other)[0]), { code: 'ENOENT' });
});
