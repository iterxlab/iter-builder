/**
 * [INPUT]: 真实 HTTPClient 固件（sketches/esp_http_large）、simulate；ITERB_E2E=1 时使用已安装的 ESP32 工具链。
 * [OUTPUT]: ESP32-C3 的真实 HTTPClient 慢读完整的 32000 字节应答，提交跨 TCP 段的 2500 字节 POST，并读到配置的状态码与响应头。
 * [POS]: test/sim 的虚拟局域网 TCP 发送路径固件回归（npm run test:sim）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const sketch = fileURLToPath(new URL('sketches/esp_http_large', import.meta.url));
const LINES = 3200;
const body = Array.from({ length: LINES }, (_, i) => `${String(i).padStart(9, '0')}\n`).join('');

test('ESP32-C3: a slow HTTPClient receives 32000 bytes intact and posts 2500 bytes to a method-specific route', { skip: !enabled }, async () => {
  const r = await simulate(await createContext({ quiet: true }), {
    sketch, fqbn: 'esp32:esp32:esp32c3', duration: '20s', until: 'done',
    circuit: { devices: [{ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass', dns: { 'files.lan': '10.0.0.5' }, http: {
      '/big': body,
      'POST /report': { status: 201, headers: { 'Content-Type': 'application/json' }, body: '{"created":true}', captureBody: true },
    } }] },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.match(r.serial, /code=200\r?\n/);
  assert.match(r.serial, /size=32000\r?\n/);
  assert.match(r.serial, /read=32000\r?\n/);
  assert.match(r.serial, new RegExp(`lines=${LINES}\r?\n`));
  assert.match(r.serial, /bad=0\r?\n/);
  assert.match(r.serial, /post=201\r?\ntype=application\/json\r?\nbody=\{"created":true\}/);
  const s = r.devices.net.state;
  const payload = Array.from({ length: 2500 }, (_, i) => String.fromCharCode(97 + i % 26)).join('');
  assert.deepEqual(s.http, [
    { host: '10.0.0.5', method: 'GET', path: '/big', status: 200 },
    { host: '10.0.0.5', method: 'POST', path: '/report', status: 201, body: payload, bodyBytes: 2500, truncated: false },
  ]);
  assert.deepEqual(s.connections.map((c) => [c.to, c.name, c.outcome]), [['10.0.0.5:80', 'files.lan', 'http'], ['10.0.0.5:80', 'files.lan', 'http']]);
});
