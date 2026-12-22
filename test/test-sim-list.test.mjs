/**
 * [INPUT]: 依赖 package.json 的 scripts["test:sim"] 与 test/sim 目录下的文件名。
 * [OUTPUT]: 全量固件测试清单回归：test/sim 里每个 *.firmware.test.mjs 都列在 npm run test:sim 里。
 *           test:sim 是手写的文件清单，描述文件流水线（1059a54 起）新增的 db-*.firmware.test.mjs 与后来的 i2s-clock / ledc-tb6612 都没进清单，
 *           “全量 test:sim 通过”因此从未跑过它们；这条测试让新加的固件测试漏登记时离线就失败。
 * [POS]: test 的离线单元测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('every ITERB_E2E test in test/sim is listed in npm run test:sim and every listed file exists', () => {
  const script = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts['test:sim'];
  const listed = new Set(script.split(/\s+/).filter((arg) => arg.startsWith('test/sim/')));
  const allSimTests = readdirSync(path.join(ROOT, 'test/sim')).filter((f) => f.endsWith('.test.mjs'));

  for (const rel of listed) {
    assert.ok(existsSync(path.join(ROOT, rel)), `test:sim references missing file: ${rel}`);
  }

  const firmware = allSimTests.filter((f) => f.endsWith('.firmware.test.mjs'));
  assert.ok(firmware.length > 0);
  assert.deepEqual(firmware.filter((f) => !listed.has(`test/sim/${f}`)), []);

  const e2eGated = allSimTests.filter((f) =>
    /process\.env\.ITERB_E2E\b/.test(readFileSync(path.join(ROOT, 'test/sim', f), 'utf8')),
  );
  assert.ok(e2eGated.length >= firmware.length);
  assert.deepEqual(
    e2eGated.filter((f) => !listed.has(`test/sim/${f}`)),
    [],
    'Every test/sim file gated by process.env.ITERB_E2E must be registered in npm run test:sim',
  );
});
