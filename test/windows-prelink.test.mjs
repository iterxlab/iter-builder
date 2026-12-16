/**
 * [INPUT]: 依赖 runCommand 和临时目录中的自建预链接脚本。
 * [OUTPUT]: 检查 Windows 平台脚本收到的路径、工作目录和退出状态。
 * [POS]: test 的 ESP32 预链接回归。只检验宿主传参，不依赖真实工具链。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCommand } from '../src/build/recipe.mjs';

test('Windows: ESP32 prelink receives two literal paths and propagates failure', { skip: process.platform !== 'win32' }, async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb prelink '));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const script = path.join(cwd, 'configure_link_libs.cmd');
  const key = 'recipe.hooks.linking.prelink.1.pattern';
  const argv = [script, '.', path.join(cwd, 'sdk & libs (!) %USERPROFILE%')];
  const cmd = { key, line: argv.join(' '), argv };
  await fs.writeFile(script, '@echo off\r\n>args.txt echo %1 %2\r\n');
  await runCommand(cmd, { cwd });
  const args = await fs.readFile(path.join(cwd, 'args.txt'), 'utf8');
  assert.equal(args.trim(), `"." "${argv[2]}"`);
  await fs.writeFile(script, '@exit /b 13\r\n');
  await assert.rejects(runCommand(cmd, { cwd }), /exit 13/);
  await assert.rejects(runCommand({ ...cmd, key: 'recipe.cpp.o.pattern' }, { cwd }), /cannot start/);
  await assert.rejects(runCommand({ ...cmd, argv: [...argv, 'extra'] }, { cwd }), /cannot start/);
  await fs.writeFile(script, '@echo off\r\n>fallback.txt echo ok\r\n');
  const prevRoot = process.env.SystemRoot;
  delete process.env.SystemRoot;
  try {
    await runCommand(cmd, { cwd });
  } finally {
    if (prevRoot !== undefined) process.env.SystemRoot = prevRoot;
  }
  assert.equal((await fs.readFile(path.join(cwd, 'fallback.txt'), 'utf8')).trim(), 'ok');
});
