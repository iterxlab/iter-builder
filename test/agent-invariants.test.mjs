/**
 * [INPUT]: 依赖 git ls-files、根目录 AGENTS.md / CLAUDE.md 与 src/sim/devices/index.mjs（DEVICE_TYPES, describeDevices）。
 * [OUTPUT]: 守卫根 AGENTS.md 体积与清洁度、禁止根 CLAUDE.md 及嵌套 AGENTS.md/CLAUDE.md、校验设备注册表懒加载键序与目录一致性。
 * [POS]: test/ 下的 agent 文档与设备注册表不变量回归测试，由 npm test 自动执行。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEVICE_TYPES, describeDevices } from '../src/sim/devices/index.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('root AGENTS.md exists, stays compact (<= 4096 bytes), and contains no stale diary or machine-local text', () => {
  const agentsPath = path.join(ROOT, 'AGENTS.md');
  assert.ok(existsSync(agentsPath), 'root AGENTS.md must exist');
  const size = statSync(agentsPath).size;
  assert.ok(size <= 4096, `root AGENTS.md must be <= 4096 bytes, got ${size}`);

  const content = readFileSync(agentsPath, 'utf8');
  assert.doesNotMatch(content, /\b202[56]-\d{2}-\d{2}\b/, 'root AGENTS.md must not contain dated diary lines');
  assert.doesNotMatch(content, /\/Users\/jrenc\//, 'root AGENTS.md must not contain local /Users/jrenc/ paths');
  assert.doesNotMatch(content, /LunarTrace/, 'root AGENTS.md must not mention LunarTrace');
});

test('no root CLAUDE.md and no nested AGENTS.md/CLAUDE.md are tracked in git', () => {
  assert.ok(!existsSync(path.join(ROOT, 'CLAUDE.md')), 'root CLAUDE.md must not exist');
  const out = execFileSync('git', ['-C', ROOT, 'ls-files'], {
    maxBuffer: 50 * 1024 * 1024,
    encoding: 'utf8',
  });
  const tracked = out.trim().split(/\r?\n/).filter(Boolean);
  const agentDocs = tracked.filter((f) => {
    const base = path.posix.basename(f);
    return base === 'AGENTS.md' || base === 'CLAUDE.md';
  });
  assert.deepEqual(agentDocs, ['AGENTS.md']);
});

test('device registry DEVICE_ORDER, DEVICE_TYPES, and describeDevices() have zero drift', () => {
  const indexSource = readFileSync(path.join(ROOT, 'src/sim/devices/index.mjs'), 'utf8');
  const orderMatch = indexSource.match(/const DEVICE_ORDER = (\[[^\]]+\]);/);
  assert.ok(orderMatch, 'src/sim/devices/index.mjs must define DEVICE_ORDER');
  const deviceOrder = JSON.parse(orderMatch[1]);

  const registeredKeys = [...DEVICE_TYPES.keys()];
  assert.equal(new Set(deviceOrder).size, deviceOrder.length, 'DEVICE_ORDER must not contain duplicates');
  assert.equal(registeredKeys.length, DEVICE_TYPES.size, 'DEVICE_TYPES keys length must match size');
  assert.deepEqual(registeredKeys, deviceOrder, 'DEVICE_TYPES keys must match DEVICE_ORDER with zero drift');

  const descriptions = describeDevices();
  assert.equal(descriptions.length, DEVICE_TYPES.size, 'describeDevices() count must match DEVICE_TYPES.size');
  assert.deepEqual(
    descriptions.map((d) => d.type),
    registeredKeys,
    'describeDevices() types and order must match DEVICE_TYPES',
  );

  for (const entry of descriptions) {
    assert.equal(entry.schema, 'iterb.device-description/1');
    assert.equal(typeof entry.type, 'string');
    assert.ok(entry.type.length > 0);
    assert.equal(entry.type, DEVICE_TYPES.get(entry.type)?.type);
    assert.ok(Array.isArray(entry.needs), `${entry.type}: needs must be array`);
    assert.ok(Array.isArray(entry.buses), `${entry.type}: buses must be array`);
    assert.ok(Array.isArray(entry.pins), `${entry.type}: pins must be array`);
    assert.ok(Array.isArray(entry.optionalPins), `${entry.type}: optionalPins must be array`);
    assert.ok(Array.isArray(entry.actions), `${entry.type}: actions must be array`);
    assert.equal(typeof entry.levelCeiling, 'string');
    assert.ok(entry.timing && typeof entry.timing === 'object', `${entry.type}: timing must be object`);
    assert.ok(Array.isArray(entry.observations), `${entry.type}: observations must be array`);
    assert.ok(Array.isArray(entry.setParams), `${entry.type}: setParams must be array`);
    assert.ok(entry.params && typeof entry.params === 'object', `${entry.type}: params must be object`);
  }
});
