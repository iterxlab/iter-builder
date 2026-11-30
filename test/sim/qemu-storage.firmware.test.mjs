/**
 * [INPUT]: 经典 ESP32 的真实 Arduino Preferences 库、QEMU 电路端口和固件进度驱动器。
 * [OUTPUT]: 验证已提交的 Flash 写入跨同一 run 两次整机掉电，新 run 仍从原镜像开始。
 * [POS]: 固件回归；ITERB_E2E=1 开启。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, prepareSimulation, simulate } from '../../src/index.mjs';
import { followFirmware } from './follow.mjs';

const sketch = fileURLToPath(new URL('./sketches/qemu_preferences', import.meta.url));
const committed = /PREFS (\d+) -> (\d+)\r?\n/;
const poweredOff = (e) => e.kind === 'power' && e.device === null && e.data.on === false;
const counts = (serial) => [...serial.matchAll(new RegExp(committed.source, 'g'))].map((m) => m.slice(1).map(Number));
const sha256 = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

test('ESP32 classic (QEMU): Preferences commits survive short power cycles without leaking into another run', { skip: process.env.ITERB_E2E !== '1' }, async (t) => {
  const ctx = await createContext({ quiet: true });
  const artifact = await prepareSimulation(ctx, {
    sketch, fqbn: 'esp32:esp32:esp32', platformVersion: '3.3.12', wired: true,
  });
  const initial = artifact.artifacts.find((a) => a.name.endsWith('.merged.bin'));
  assert.ok(initial, 'the wired artifact has a complete initial flash image');
  // The file has its own node:test process. Isolate the actual QEMU scratch
  // directory to check it is removed even when the host aborts the run.
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'iterb-e4-'));
  const tempKeys = ['TEMP', 'TMP', 'TMPDIR'];
  const prior = tempKeys.map((key) => process.env[key]);
  t.after(async () => {
    for (const [i, key] of tempKeys.entries()) {
      if (prior[i] === undefined) delete process.env[key]; else process.env[key] = prior[i];
    }
    await rmdir(scratch);
  });
  for (const key of tempKeys) process.env[key] = scratch;
  const circuit = { devices: [] };
  const run = async (steps) => {
    const follow = followFirmware(steps);
    const { control, signal, onSerial, onDeviceEvent } = follow;
    const r = await simulate(ctx, { artifact, circuit, duration: '60s', control, signal, onSerial, onDeviceEvent });
    assert.equal(r.stoppedBy, 'followed', r.serial);
    assert.equal(r.clock.controlled, false);
    assert.deepEqual(r.firmware.image, { path: initial.path, sha256: initial.sha256 });
    assert.deepEqual(await readdir(scratch), [], 'aborted run left temporary QEMU files in ' + scratch);
    return r;
  };
  const cycle = (n) => [
    { name: 'committed ' + n, serial: committed, send: [{ power: false }] },
    // No sleep after the acknowledgement: power comes back on the next world pump.
    { name: 'off ' + n, event: poweredOff, send: [{ power: true }] },
  ];
  const last = { name: 'last commit', serial: committed };
  const cycled = await run([...cycle(1), ...cycle(2), last]);
  const fresh = await run([last]);
  const imageHash = await sha256(initial.path);
  const acrossPower = counts(cycled.serial);
  const cleanBoot = counts(fresh.serial);
  assert.equal(imageHash, initial.sha256);
  assert.deepEqual(acrossPower, [[0, 1], [1, 2], [2, 3]], cycled.serial);
  assert.deepEqual([cycled.boot.starts, cycled.boot.setupEntries], [3, 3]);
  assert.deepEqual(cleanBoot, [[0, 1]], fresh.serial);
  assert.deepEqual([fresh.boot.starts, fresh.boot.setupEntries], [1, 1]);
  console.log('Preferences cold boots:', JSON.stringify(acrossPower), 'fresh:', JSON.stringify(cleanBoot), 'initial SHA-256:', imageHash);
});
