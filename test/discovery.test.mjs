/**
 * [INPUT]: 依赖 src/device/discovery.mjs 的 waitForNewPort。
 * [OUTPUT]: 1200 bps 复位后等烧录口的回归：新端口优先、3 s 后原端口回归、超时回原端口、枚举错误外传。
 * [POS]: test 的端口发现测试；注入假时钟与假枚举，离线且瞬时完成。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForNewPort } from '../src/device/discovery.mjs';

/* 假时钟：sleep 只推进时间；script(t) 给出 t 时刻的端口列表 */
function fake(script) {
  let t = 0;
  const calls = [];
  return {
    calls, elapsed: () => t,
    opts: { now: () => t, sleep: async (ms) => { t += ms; }, list: async () => { calls.push(t); return script(t); } },
  };
}

test('new port wins immediately; first in enumeration order; caller arrays untouched', async () => {
  const before = ['/dev/ttyACM0'];
  const f = fake((t) => (t < 1000 ? [] : ['/dev/ttyACM0', '/dev/ttyACM1', '/dev/ttyACM2']));
  assert.equal(await waitForNewPort({}, before, '/dev/ttyACM0', 10000, f.opts), '/dev/ttyACM1');
  assert.ok(f.elapsed() >= 1000 && f.elapsed() < 1500);
  assert.ok(f.calls[0] >= 500, 'first check after the 0.5 s settle');
  assert.deepEqual(before, ['/dev/ttyACM0']);
});

test('original port returning counts only after 3 s', async () => {
  const f = fake(() => ['COM3']);
  assert.equal(await waitForNewPort({}, ['COM3'], 'COM3', 10000, f.opts), 'COM3');
  assert.ok(f.elapsed() >= 3000 && f.elapsed() < 3500);
  assert.ok(f.calls.length > 1, 'saw the original before 3 s but kept waiting');
});

test('timeout returns the original port without throwing; non-positive timeout still settles 0.5 s', async () => {
  const f = fake(() => []);
  assert.equal(await waitForNewPort({}, ['COM3'], 'COM3', 2000, f.opts), 'COM3');
  assert.equal(f.elapsed(), 2000);
  assert.ok(f.calls.length > 3);
  const z = fake(() => ['COM9']);
  assert.equal(await waitForNewPort({}, [], 'COM3', 0, z.opts), 'COM3');
  assert.equal(z.elapsed(), 500);
});

test('enumeration failure propagates unchanged', async () => {
  const err = Object.assign(new Error('boom'), { code: 'DISCOVERY_TIMEOUT' });
  const f = fake(() => { throw err; });
  await assert.rejects(waitForNewPort({}, [], 'COM3', 5000, f.opts), (e) => e === err && e.code === 'DISCOVERY_TIMEOUT');
});

test('real timers with a short limit: returns in time', async () => {
  const t0 = Date.now();
  assert.equal(await waitForNewPort({}, ['a'], 'a', 700, { list: async () => ['a'] }), 'a');
  assert.ok(Date.now() - t0 < 1500);
});
