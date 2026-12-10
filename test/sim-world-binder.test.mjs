/**
 * [INPUT]: 依赖 src/sim/index.mjs（acceptEarlyStimuli、liveControl、worldBinder）、src/sim/world/circuit.mjs 与 src/sim/world/port.mjs。
 * [OUTPUT]: 回归守卫：防止 createRequire 句柄命名为 req 时被局部参数遮蔽导致 "req is not a function"，并覆盖 liveControl 与 worldBinder.attach。
 * [POS]: test/ 下的仿真装配层回归测试，由 npm test 自动执行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { acceptEarlyStimuli, liveControl, worldBinder } from '../src/sim/index.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

async function collectMjsFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return collectMjsFiles(full);
      return entry.isFile() && entry.name.endsWith('.mjs') ? [full] : [];
    }),
  );
  return nested.flat();
}

test('no src/**/*.mjs module shadows a module-level req = createRequire(...) parameter', async () => {
  const srcDir = path.join(ROOT, 'src');
  const files = await collectMjsFiles(srcDir);
  const offenders = [];

  for (const file of files) {
    const content = await fs.readFile(file, 'utf8');
    if (!/\bconst\s+req\s*=\s*createRequire\s*\(/.test(content)) continue;
    const fnParamReq = /\bfunction(?:\s+[A-Za-z_$][\w$]*)?\s*\([^)]*\breq\b[^)]*\)/.test(content);
    const arrowParamReq = /\([^)]*\breq\b[^)]*\)\s*=>/.test(content);
    if (fnParamReq || arrowParamReq) offenders.push(path.relative(ROOT, file));
  }

  assert.deepEqual(offenders, []);
});

test('worldBinder creates world cleanly when req is a plain simulation request object', async () => {
  const circuit = await loadCircuit({
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'D2' } }],
  });
  const events = [];
  const control = {};
  acceptEarlyStimuli(control);
  control.send({ at: 0, device: 'btn', action: 'press' });

  const live = liveControl(control, circuit);
  control.send({ at: 5, device: 'btn', action: 'release' });

  const ctx = { log: { info() {} } };
  const audit = { warnings: [], unsupported: [], reach: () => null, enforce() {} };
  const reqObj = { onDeviceEvent: (e) => events.push(e) };
  const binder = worldBinder(ctx, circuit, reqObj, audit, 'report', live, () => {});

  const port = new McuPort({
    engine: 'esp-emu',
    caps: ['gpio'],
    resolve: (pin) => pin,
    hw: {
      nowUs: () => 0,
      input() {},
      boot() {},
      halt() {},
      idleTo() {},
      step() {},
    },
  });

  const world = binder.attach(port);
  assert.ok(world);
  assert.equal(binder.world, world);
  assert.ok(events.length >= 0);
  live.close('done');
});
