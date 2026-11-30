/**
 * [INPUT]: 依赖 bin/iterb.mjs（子进程）、src/cli.mjs 的 parseArgs。
 * [OUTPUT]: 参数解析、帮助、未知命令、--json 错误信封与退出码的回归；sim --seed 的帮助与用法错误。
 * [POS]: test 的 CLI 契约测试；agent 依赖“stdout 只有一个信封 + 稳定错误码 + 退出码”。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../src/cli.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'iterb.mjs');
const run = (...args) => spawnSync(process.execPath, [BIN, ...args], {
  encoding: 'utf8', env: { ...process.env, ITERB_HOME: path.join(os.tmpdir(), 'iterb-cli-test'), ITERB_NO_PROXY_REEXEC: '1' },
});

test('parseArgs: aliases, =values, booleans, positionals, --', () => {
  const r = parseArgs(['sk', '-b', 'a:b:c', '--out=x', '--clean', '--', '-z'], { alias: { b: 'board' }, boolean: ['clean'] });
  assert.deepEqual(r, { flags: { board: 'a:b:c', out: 'x', clean: true }, positional: ['sk', '-z'] });
});

test('parseArgs: repeatable options collect into arrays', () => {
  const r = parseArgs(['--build-property', 'a=1', '--build-property=b=2'], { repeat: ['build-property'] });
  assert.deepEqual(r.flags['build-property'], ['a=1', 'b=2']);
});

test('help lists every command', () => {
  const r = run('help');
  assert.equal(r.status, 0);
  for (const c of ['build', 'upload', 'sim', 'monitor', 'ports', 'lib', 'search', 'install']) assert.match(r.stdout, new RegExp(`iterb ${c}`));
});

test('unknown command exits 2 with USAGE', () => {
  const r = run('nope', '--json');
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).error.code, 'USAGE');
});

test('--json error envelope is the only stdout content', () => {
  const r = run('build', '.', '-b', 'not-a-fqbn', '--json');
  assert.equal(r.status, 2);
  const env = JSON.parse(r.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.error.code, 'BOARD_ALIAS_UNKNOWN');
  assert.ok(env.error.fix);
});

test('sim --seed: documented in the help, and a seed that is not a non-negative safe integer is a usage error before anything is built', () => {
  assert.match(run('sim', '--help').stdout, /--seed <n>/);
  for (const bad of ['abc', '-1', '1.5', '99999999999999999999']) {
    const r = run('sim', '.', '-b', 'uno', `--seed=${bad}`, '--json');
    assert.equal(r.status, 2, `--seed=${bad}: ${r.stdout}`);
    const { error } = JSON.parse(r.stdout);
    assert.equal(error.code, 'USAGE');
    assert.match(error.message, /seed/);
    assert.match(error.fix, /--seed/);
  }
});
