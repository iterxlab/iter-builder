/**
 * [INPUT]: 依赖 src/index 的 simulate/createContext，test/sim/sketches/esp_ble_sig128（真实 BLE 库，128 位写的 180D / 2A37）。
 * [OUTPUT]: ESP32-C3 上两种 UUID 写法都能订阅；缺失 UUID 有结构化失败；跨 ATT MTU 完成长属性读写并逐字节回读。
 * [POS]: test/sim 的固件级回归；ITERB_E2E=1 时运行。离线规则在 host.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

async function subscribeAs(uuid, extra = []) {
  const ctx = await createContext({ quiet: true });
  const circuit = { devices: [{ id: 'phone', type: 'ble-central', autoConnect: true }], stimuli: [{ at: 0, device: 'phone', action: 'subscribe', uuid }, ...extra] };
  return simulate(ctx, { sketch: path.join(HERE, 'sketches', 'esp_ble_sig128'), fqbn: 'esp32:esp32:esp32c3', duration: '5s', circuit });
}

test('ESP32-C3: a characteristic defined with a 128-bit SIG UUID is subscribed by "2a37" and by the full 128-bit form alike', { skip: !enabled }, async () => {
  for (const uuid of ['2a37', '00002A37-0000-1000-8000-00805F9B34FB']) {
    const r = await subscribeAs(uuid);
    const { services, notifications, failures, log } = r.devices.phone.state;
    assert.match(r.serial, /linked/);
    assert.deepEqual(failures, [], `${uuid}: ${JSON.stringify(log)}`);
    const svc = services.find((s) => s.uuid === '180d');
    assert.ok(svc, `services ${services.map((s) => s.uuid)}`);
    assert.equal(svc.characteristics[0].uuid, '2a37');
    assert.ok(notifications.length >= 2 && notifications.every((n) => n.uuid === '2a37'), `${uuid}: ${notifications.length} notification(s)`);
  }
});

test('ESP32-C3: subscribing to a UUID the firmware does not have is a structured failure, not silence', { skip: !enabled }, async () => {
  const r = await subscribeAs('2a38');
  const { failures, notifications } = r.devices.phone.state;
  assert.deepEqual(failures.map(({ message, ...f }) => f), [{ action: 'subscribe', code: 'BLE_TARGET_NOT_FOUND', uuid: '2a38' }]);
  assert.match(failures[0].message, /characteristics: .*2a37/);
  assert.deepEqual(notifications, []);
});

test('ESP32-C3: the virtual phone reads a 260-byte attribute, writes 300 bytes and reads back the entire binary value', { skip: !enabled }, async () => {
  const uuid = 'de25be4a-0843-4dc8-a7cb-a65195fc33ae';
  const initial = Buffer.from(Array.from({ length: 260 }, (_, i) => i % 251));
  const written = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 7 + 1) % 256));
  const r = await subscribeAs('2a37', [
    { at: 0, device: 'phone', action: 'read', uuid },
    { at: 0, device: 'phone', action: 'write', uuid, data: written.toString('base64') },
    { at: 0, device: 'phone', action: 'read', uuid },
  ]);
  const s = r.devices.phone.state;
  assert.ok(s.mtu < written.length);
  assert.deepEqual(s.failures, [], JSON.stringify(s.log));
  assert.deepEqual(s.log.filter((op) => op.uuid === uuid).map((op) => [op.kind, op.value && Buffer.from(op.value, 'base64')]), [['read', initial], ['written', undefined], ['read', written]]);
});
