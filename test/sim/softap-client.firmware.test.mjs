/**
 * [INPUT]: 真实 Arduino 固件（WiFi.softAP + WebServer、ESPAsyncWebServer 3.12.1 + Async TCP 3.5.0、TB6612 小车）、simulate；ITERB_E2E=1 时使用已安装的 ESP32 工具链（库按版本下载）。
 * [OUTPUT]: 虚拟手机 wifi-client 连固件自己的热点：C3 / S3 上关联（esp-emu 内建客户端 + 固件认证者）、固件 DHCP 给的地址、HTTP 执行固件 handler 并改变 GPIO / 电机驱动；
 *           错误口令、SSID 不同真连不上，固件没开 AP 时 not-associated（no-ap），wifi-ap 的 request 对只开软 AP 的固件仍是 no-station。
 * [POS]: test/sim 的固件软 AP 虚拟手机端到端回归（npm run test:sim 里）；离线协议证据见 wifi-client.test.mjs，经典 ESP32（QEMU 无 Wi-Fi）拒绝虚拟手机的能力判定见 capabilities.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const sketch = (name) => fileURLToPath(new URL(`sketches/${name}`, import.meta.url));
const phone = (extra = {}) => ({ id: 'phone', type: 'wifi-client', ssid: 'iterb-device', password: 'device-pass', ...extra });
const run = async (opts) => simulate(await createContext({ quiet: true }), opts);

for (const [board, fqbn] of [['ESP32-C3', 'esp32:esp32:esp32c3'], ['ESP32-S3', 'esp32:esp32:esp32s3']]) {
  test(`${board}: a virtual phone joins the firmware soft AP, leases from its DHCP server and drives WebServer handlers`, { skip: !enabled }, async () => {
    const r = await run({
      sketch: sketch('esp_softap_web'), fqbn, duration: '5s',
      circuit: {
        devices: [phone()],
        stimuli: [{ at: '3s', device: 'phone', action: 'request', path: '/api/set?state=1', timeout: '1s' }, { at: '4.2s', device: 'phone', action: 'request', path: '/api/set?state=0', timeout: '1s' }],
        probes: [{ pin: 'GPIO5', path: 'level', at: '2.9s' }, { pin: 'GPIO5', path: 'level', at: '4.1s' }, { pin: 'GPIO5', path: 'level', at: '4.9s' }],
      },
    });
    const s = r.devices.phone.state;
    assert.equal(s.associated, true);
    assert.equal(s.mac, r.radio.wifi.softAp.stations[0], 'the station the firmware driver reported after the handshake');
    assert.deepEqual(s.dhcp.map((e) => `${e.dir}:${e.type}`), ['out:discover', 'in:offer', 'out:request', 'in:ack']);
    assert.deepEqual([s.lease.ip, s.lease.server], ['192.168.4.2', '192.168.4.1']);
    assert.deepEqual(s.requests.map((x) => [x.outcome, x.status, x.body, x.to]), [['response', 200, 'on', '192.168.4.1:80'], ['response', 200, 'off', '192.168.4.1:80']]);
    assert.deepEqual(r.probes.map((p) => p.values[0].value), [0, 1, 0]);
  });
}

test('ESP32-C3: ESPAsyncWebServer on the firmware soft AP answers the virtual phone', { skip: !enabled }, async () => {
  const r = await run({
    sketch: sketch('esp_softap_async'), fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', lockedLibraries: ['ESP Async WebServer@3.12.1', 'Async TCP@3.5.0'], duration: '4s',
    circuit: {
      devices: [phone({ ssid: 'iterb-async', password: 'async-pass' })],
      stimuli: [{ at: '3s', device: 'phone', action: 'request', path: '/api/set?state=1', timeout: '800ms' }],
      probes: [{ pin: 'GPIO5', path: 'level', at: '2.9s' }, { pin: 'GPIO5', path: 'level', at: '3.9s' }],
    },
  });
  assert.deepEqual(r.devices.phone.state.requests.map((x) => [x.outcome, x.status, x.body]), [['response', 200, 'on']]);
  assert.deepEqual(r.probes.map((p) => p.values[0].value), [0, 1]);
});

test('ESP32-C3: a web-controlled car — the forward command sets both TB6612 channels, the 500 ms watchdog stops them', { skip: !enabled }, async () => {
  const r = await run({
    sketch: sketch('esp_softap_car'), fqbn: 'esp32:esp32:esp32c3', duration: '4.5s',
    circuit: {
      devices: [phone({ ssid: 'rc-car', password: 'drive-pass' }), { id: 'drv', type: 'h-bridge', chip: 'tb6612fng', pins: { ain1: 'GPIO6', ain2: 'GPIO7', pwma: 'GPIO10', bin1: 'GPIO3', bin2: 'GPIO4', pwmb: 'GPIO5' } }],
      stimuli: [{ at: '3s', device: 'phone', action: 'request', path: '/drive?dir=fwd&speed=60', timeout: '1s' }],
      probes: ['2.9s', '3.3s', '4.2s'].flatMap((at) => [{ device: 'drv', path: 'a.dutyPct', at }, { device: 'drv', path: 'b.dutyPct', at }, { device: 'drv', path: 'a.direction', at }]),
    },
  });
  assert.deepEqual(r.devices.phone.state.requests.map((x) => [x.outcome, x.body]), [['response', 'moving']]);
  const [before, during, after] = [0, 3, 6].map((i) => r.probes.slice(i, i + 3).map((p) => p.values[0].value));
  assert.deepEqual(before, [0, 0, 'coast']);
  assert.ok(Math.abs(during[0] - 60) < 1 && Math.abs(during[1] - 60) < 1 && during[2] === 'forward', JSON.stringify(during));
  assert.deepEqual(after, [0, 0, 'coast']);
});

test('ESP32-C3: a wrong passphrase or a different SSID never joins; the firmware sees no completed handshake from a wrong passphrase', { skip: !enabled }, async () => {
  const stimuli = [{ at: '3s', device: 'phone', action: 'request', path: '/api/set?state=1' }];
  const wrong = await run({ sketch: sketch('esp_softap_web'), fqbn: 'esp32:esp32:esp32c3', duration: '3.5s', circuit: { devices: [phone({ password: 'not-the-pass' })], stimuli, probes: [{ pin: 'GPIO5', path: 'level', at: '3.4s' }] } });
  const w = wrong.devices.phone.state;
  assert.deepEqual([w.associated, w.association.reason, w.lease, w.requests[0].outcome], [false, 'wrong-password', null, 'not-associated']);
  assert.deepEqual(wrong.radio.wifi.softAp.stations, [], 'the firmware authenticator rejected the handshake');
  assert.equal(wrong.probes[0].values[0].value, 0);
  const other = await run({ sketch: sketch('esp_softap_web'), fqbn: 'esp32:esp32:esp32c3', duration: '3.5s', circuit: { devices: [phone({ ssid: 'another-ap' })], stimuli } });
  const o = other.devices.phone.state;
  assert.deepEqual([o.associated, o.association.reason, o.association.ap.ssid, o.requests[0].outcome], [false, 'ssid-mismatch', 'iterb-device', 'not-associated']);
});

test('ESP32-C3: firmware without a soft AP has nothing to join; wifi-ap requests to a soft-AP-only firmware stay no-station', { skip: !enabled }, async () => {
  const sta = await run({ sketch: sketch('esp_webserver'), fqbn: 'esp32:esp32:esp32c3', duration: '3s', circuit: { devices: [phone({ ssid: 'lab-net', password: 'secret-pass' })], stimuli: [{ at: '2.5s', device: 'phone', action: 'request' }] } });
  assert.deepEqual([sta.devices.phone.state.association.reason, sta.devices.phone.state.requests[0].outcome], ['no-ap', 'not-associated']);
  const ap = await run({ sketch: sketch('esp_softap_web'), fqbn: 'esp32:esp32:esp32c3', duration: '3s', circuit: { devices: [{ id: 'net', type: 'wifi-ap', provisioned: false }], stimuli: [{ at: '2.5s', device: 'net', action: 'request', timeout: '400ms' }] } });
  assert.equal(ap.devices.net.state.requests[0].outcome, 'no-station');
});

/* 经典 ESP32（QEMU 无 Wi-Fi）拒绝虚拟手机只取决于能力表（没有 wifi-softap-peer），与固件无关：离线断言在 capabilities.test.mjs */
