/**
 * [INPUT]: 真实 Arduino WebServer 固件、simulate；ITERB_E2E=1 时使用已安装的 ESP32 工具链。
 * [OUTPUT]: ESP32-C3 的 HTTP 请求、Basic Auth、POST 与真实 GPIO 改变证据；软 AP 不伪造客户端连接。
 * [POS]: test/sim 的虚拟局域网 HTTP 客户端固件回归。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const fqbn = 'esp32:esp32:esp32c3';
const sketch = (name) => fileURLToPath(new URL(`sketches/${name}`, import.meta.url));

test('ESP32-C3: virtual LAN HTTP requests execute firmware WebServer handlers and toggle GPIO', { skip: !enabled }, async () => {
  const events = [];
  const r = await simulate(await createContext({ quiet: true }), {
    sketch: sketch('esp_webserver'), fqbn, duration: '6s',
    onDeviceEvent: (e) => { if (e.kind === 'request') events.push(e.data); },
    circuit: {
      devices: [{ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass' }],
      stimuli: [
        { at: '3s', device: 'net', action: 'request', path: '/api/set?state=1', id: 'on' },
        { at: '3.5s', device: 'net', action: 'request', path: '/api/state' },
        { at: '4s', device: 'net', action: 'request', path: '/api/state', auth: { user: 'admin', password: 's3cret' } },
        { at: '4.5s', device: 'net', action: 'request', method: 'POST', path: '/api/echo', body: 'hello body', headers: { 'Content-Type': 'text/plain' } },
        { at: '5s', device: 'net', action: 'request', path: '/api/set?state=0', id: 'off' },
      ],
      probes: [{ pin: 'GPIO5', path: 'level', at: '3.4s' }, { pin: 'GPIO5', path: 'level', at: '5.5s' }],
    },
  });
  assert.match(r.serial, /listening/);
  const requests = r.devices.net.state.requests;
  assert.deepEqual(requests.map((x) => [x.outcome, x.status]), [['response', 200], ['response', 401], ['response', 200], ['response', 200], ['response', 200]]);
  assert.deepEqual(requests.map((x) => x.body), ['{"state":1}', '', '{"state":1}', 'hello body', '{"state":0}']);
  assert.equal(requests[2].headers['x-device'], 'iterb-test');
  assert.deepEqual(r.probes.map((x) => x.values[0].value), [1, 0]);
  assert.equal(events.length, 5);
});

test('ESP32-C3: firmware soft AP alone has no virtual STA peer, HTTP is not fabricated', { skip: !enabled }, async () => {
  const r = await simulate(await createContext({ quiet: true }), {
    sketch: sketch('esp_softap_web'), fqbn, duration: '5s',
    circuit: {
      devices: [{ id: 'net', type: 'wifi-ap', provisioned: false }],
      stimuli: [{ at: '4s', device: 'net', action: 'request', timeout: '500ms' }],
    },
  });
  assert.match(r.serial, /listening/);
  assert.equal(r.devices.net.state.requests[0].outcome, 'no-station');
});
