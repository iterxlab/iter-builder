/**
 * [INPUT]: 依赖 src/index 的 simulate/createContext，test/sim/follow 的 followFirmware，test/sim/sketches/esp_ble_central（Arduino BLE 库做中心；ESP32-C3 上是 NimBLE 主机）。
 * [OUTPUT]: 端到端证据（ESP32-C3，esp-emu）：固件的主动扫描找到虚拟信标（名字来自扫描响应、RSSI、iBeacon 厂商数据）与虚拟外设；连上 ble-peripheral，读电量特征、订阅、
 *           收到场景推送的通知；固件写入的命令被外设记下。外设记录的读 / 订阅 / 写与固件串口逐项对上，没有 unmodeled。
 * [POS]: test/sim 的固件级回归；ITERB_E2E=1 时运行。离线规则在 ble-peripheral.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { followFirmware } from './follow.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const IBEACON = '4c000215fda50693a4e24fb1afcfc6eb0764782500010002c5';
const COMMAND = 'beb5483e-36e1-4688-b7f5-ea07361b26a8';

const CIRCUIT = {
  devices: [
    { id: 'beacon', type: 'ble-peripheral', address: 'c0:de:00:00:00:02', name: 'iterb-beacon', nameIn: 'scan-response', connectable: false, manufacturerData: IBEACON, rssi: -71 },
    {
      id: 'tag', type: 'ble-peripheral', name: 'iterb-tag', rssi: -55,
      gatt: [
        { uuid: '180f', characteristics: [{ uuid: '2a19', properties: ['read', 'notify'], data: Buffer.from([87]).toString('base64') }] },
        { uuid: '4fafc201-1fb5-459e-8fcc-c5c9c331914b', characteristics: [{ uuid: COMMAND, properties: ['write'] }] },
      ],
    },
  ],
};

test('ESP32-C3 as BLE central: scan finds the beacon and the peripheral, connects, reads, subscribes, receives a scenario notification and writes', { skip: !enabled }, async () => {
  const follow = followFirmware([
    { name: 'wrote', serial: /wrote=1/, send: [{ device: 'tag', action: 'notify', uuid: '2a19', data: Buffer.from([42]).toString('base64') }] },
    { name: 'notified', serial: /notify=42/ },
  ]);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: path.join(HERE, 'sketches', 'esp_ble_central'), fqbn: 'esp32:esp32:esp32c3', duration: '15s', circuit: CIRCUIT,
    control: follow.control, signal: follow.signal, onSerial: follow.onSerial, onDeviceEvent: follow.onDeviceEvent,
  });
  assert.equal(r.stoppedBy, 'followed', r.serial);
  /* (a) 扫描：信标的名字只在扫描响应里（主动扫描才拿得到），RSSI 与 iBeacon 厂商数据原样 */
  assert.match(r.serial, new RegExp(`found name=iterb-beacon rssi=-71 addr=c0:de:00:00:00:02 mfg=${IBEACON}`));
  assert.match(r.serial, /found name=iterb-tag rssi=-55 addr=c0:de:00:00:00:01 mfg=\n/);
  const beacon = r.devices.beacon.state;
  assert.ok(beacon.reported > 0 && beacon.scanResponses > 0, JSON.stringify({ reported: beacon.reported, scanResponses: beacon.scanResponses }));
  assert.equal(beacon.connections, 0);
  /* (b) 连接与 GATT */
  assert.match(r.serial, /connected\r?\nlevel=87\r?\nsubscribed\r?\nwrote=1/);
  assert.match(r.serial, /notify=42 len=1 kind=notification/);
  const tag = r.devices.tag.state;
  assert.equal(tag.connected, true);
  assert.ok(tag.reads.some((x) => x.uuid === '2a19'), JSON.stringify(tag.reads));
  assert.deepEqual(tag.subscriptions.map(({ uuid, notify, indicate }) => ({ uuid, notify, indicate })), [{ uuid: '2a19', notify: true, indicate: false }]);
  assert.deepEqual(tag.writes.map((w) => [w.uuid, Buffer.from(w.value, 'base64').toString(), w.withResponse]), [[COMMAND, 'hello-peripheral', true]]);
  assert.deepEqual(tag.notifications.map((n) => [n.uuid, n.sent, n.via]), [['2a19', true, 'notification']]);
  assert.equal(tag.unmodeled, 0, JSON.stringify(tag.log.filter((l) => l.kind === 'unmodeled')));
  assert.ok(r.radio.linked.some((l) => l.use === 'ble'));
  assert.ok(!(r.warnings ?? []).some((w) => w.driver === 'bt-classic'));
});
