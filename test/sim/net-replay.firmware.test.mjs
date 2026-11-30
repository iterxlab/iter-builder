/**
 * [INPUT]: 依赖 src/index 的 simulate/createContext，真实 BLE / Wi-Fi / PubSubClient 固件（sketches/esp_ble_tick、esp_ble、esp_wifi、esp_mqtt_iot）；ITERB_E2E=1 时运行。
 * [OUTPUT]: 端到端证据（ESP32-C3，esp-emu）：同一固件、电路、刺激与种子跑两次，再在同一进程里加主机负载（每 2 ms 忙等 1.5 ms）跑一次，
 *           对端（虚拟手机、虚拟局域网、虚拟 broker）的设备事件时间线与最终状态逐值相同。根因回归：虚拟手机曾用 Promise 串起 ATT 回合，
 *           续接要等运行循环按墙钟让出事件循环，订阅时刻与通知数随主机负载变化。
 * [POS]: test/sim 的固件级回归；离线规则在 host.test.mjs（ble-central 回应同步续接）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const sketch = (name) => fileURLToPath(new URL(`sketches/${name}`, import.meta.url));
const fqbn = 'esp32:esp32:esp32c3';

/* 主机负载：同一进程里每 2 ms 忙等 1.5 ms，让运行循环的墙钟时间片与事件循环让出点都和空载时不同 */
function hostLoad() {
  const timer = setInterval(() => { const t = performance.now(); while (performance.now() - t < 1.5); }, 2);
  return () => clearInterval(timer);
}

async function trace(options, { load = false } = {}) {
  const stop = load ? hostLoad() : () => {};
  const events = [];
  try {
    const r = await simulate(await createContext({ quiet: true }), { fqbn, seed: 0, ...options,
      onDeviceEvent: (e) => events.push([e.us, e.device, e.kind, JSON.stringify(e.data)]) });
    return { events, devices: Object.fromEntries(Object.entries(r.devices).map(([id, d]) => [id, d.state])), serial: r.serial };
  } finally { stop(); }
}

async function assertRepeatable(options) {
  const first = await trace(options);
  const second = await trace(options);
  const loaded = await trace(options, { load: true });
  for (const [name, run] of [['second run', second], ['run under host load', loaded]]) {
    assert.deepEqual(run.events, first.events, `${name}: peer event timeline`);
    assert.deepEqual(run.devices, first.devices, `${name}: final peer state`);
    assert.equal(run.serial, first.serial, `${name}: firmware serial`);
  }
  return first;
}

const BLE_TICK = '6f3a0002-9c2b-4d7e-8a11-5b7f2e6d9c01';

test('ESP32-C3 BLE notify every 10 ms: the phone subscribes at the same instant and counts the same notifications on every run, also under host load', { skip: !enabled }, async () => {
  const r = await assertRepeatable({ sketch: sketch('esp_ble_tick'), duration: '4s', circuit: {
    devices: [{ id: 'phone', type: 'ble-central' }],
    stimuli: [{ at: 1500, device: 'phone', action: 'connect' }, { at: 1500, device: 'phone', action: 'subscribe', uuid: BLE_TICK }],
  } });
  const subscribed = r.events.find(([, device, kind]) => device === 'phone' && kind === 'subscribed');
  assert.ok(subscribed && subscribed[0] >= 1_500_000, JSON.stringify(subscribed));
  assert.ok(r.devices.phone.notifications.length > 100, `notifications ${r.devices.phone.notifications.length}`);
});

test('ESP32-C3 BLE read / write / subscribe queued at t=0: same outcomes at the same instants on every run', { skip: !enabled }, async () => {
  const uuid = 'beb5483e-36e1-4688-b7f5-ea07361b26';
  const r = await assertRepeatable({ sketch: sketch('esp_ble'), duration: '3s', circuit: {
    devices: [{ id: 'phone', type: 'ble-central', autoConnect: true }],
    stimuli: [{ at: 0, device: 'phone', action: 'read', uuid: `${uuid}a8` }, { at: 0, device: 'phone', action: 'write', uuid: `${uuid}a9`, text: 'over-gatt' }, { at: 0, device: 'phone', action: 'subscribe', uuid: `${uuid}aa` }],
  } });
  assert.deepEqual(r.devices.phone.failures, []);
  assert.ok(r.devices.phone.notifications.length >= 2);
});

test('ESP32-C3 Wi-Fi STA: DNS, HTTP and UDP with the virtual LAN happen at the same instants on every run', { skip: !enabled }, async () => {
  const r = await assertRepeatable({ sketch: sketch('esp_wifi'), duration: '6s', circuit: {
    devices: [{ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass', dns: { 'device.lan': '10.0.0.5' }, http: { '/hello': 'world' }, udpEcho: [7777] }],
  } });
  assert.match(r.serial, /http=world/);
});

test('ESP32-C3 PubSubClient: connect, telemetry and scenario commands through the virtual broker happen at the same instants on every run', { skip: !enabled }, async () => {
  const r = await assertRepeatable({ sketch: sketch('esp_mqtt_iot'), lockedLibraries: ['PubSubClient@2.8.0'], duration: '9s', circuit: {
    devices: [{ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass', mqtt: { users: { esp: 'esp-pass' } } }],
    stimuli: [{ at: '6s', device: 'net', action: 'mqtt-publish', topic: 'lab/esp/cmd', payload: 'on', qos: 1 }, { at: '8s', device: 'net', action: 'mqtt-publish', topic: 'lab/esp/cmd', payload: 'off' }],
  } });
  assert.match(r.serial, /cmd=on[\s\S]*cmd=off/);
});
