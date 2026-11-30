/**
 * [INPUT]: Public simulate API, WiFiEsp 2.2.2 and the e10_wifiesp / e10_wifiesp_server sketches.
 * [OUTPUT]: UNO evidence for the esp-at model as an ESP-01 on SoftwareSerial at 9600 joined to the circuit's wifi-ap (an MCU without a radio:
 *           the module provides the Wi-Fi station). WiFiEsp's init (AT, AT+RST, ATE0, CWMODE, CIPMUX, CIPDINFO, CWAUTOCONN, CWDHCP, GMR) all get
 *           their answers, CWJAP_CUR joins and CIFSR gives 192.168.4.2; as a client it resolves api.lan through the virtual DNS, sends a GET in
 *           CIPSEND chunks and reads the body from +IPD until "<id>,CLOSED"; as a server (CIPSERVER) it answers the LAN computer's request action.
 *           Nothing is unmodeled once the circuit gives the AT+GMR text.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
/* AT+GMR 的三行：IS V3.0.5 附录 C 的例子（模型不猜版本字符串，电路给出） */
const VERSION = ['AT version:0.23.0.0(Apr 24 2015 21:11:01)', 'SDK version:1.0.1', 'compile time:Apr 24 2015 21:19:31'];
const module = { id: 'esp', type: 'esp-at', baud: 9600, pins: { tx: 'D3', rx: 'D2' }, version: VERSION };

test('UNO: WiFiEsp client joins the virtual AP and reads an HTTP body through an ESP-01', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/e10_wifiesp/', import.meta.url)), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['WiFiEsp@2.2.2'],
    duration: '40s', until: 'WIFI done',
    circuit: { devices: [module, { id: 'ap', type: 'wifi-ap', ssid: 'lab', password: 'secret-pw', dns: { 'api.lan': '10.0.0.5' }, http: { '/v': 'v=42' } }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /Initilization successful - 1\.0\.1/);
  assert.match(result.serial, /init 3\r?\n.*join 1\r?\nip 192\.168\.4\.2\r?\n/s);
  assert.match(result.serial, /connect 1\r?\n.*body v=42\r?\nclosed\r?\nWIFI done/s);
  const esp = result.devices.esp.state;
  assert.equal(esp.unmodeled, 0);
  assert.equal(esp.bytesReceived, 61);
  assert.equal(esp.sent.map((s) => s.text).join(''), 'GET /v HTTP/1.1\r\nHost: api.lan\r\nConnection: close\r\n\r\n');
  const ap = result.devices.ap.state;
  assert.deepEqual(ap.station, { mac: '18:fe:35:98:d3:7b', ip: '192.168.4.2' });
  assert.deepEqual(ap.connections, [{ to: '10.0.0.5:80', name: 'api.lan', outcome: 'http' }]);
  assert.deepEqual(ap.http.map((h) => [h.path, h.status]), [['/v', 200]]);
});

test('UNO: WiFiEsp server on an ESP-01 answers the LAN computer', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {}; let out = ''; let asked = false;
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/e10_wifiesp_server/', import.meta.url)), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['WiFiEsp@2.2.2'],
    duration: '40s', until: 'served', control,
    onSerial(chunk) { out += chunk; if (!asked && /serving \d/.test(out)) { asked = true; control.send({ device: 'ap', action: 'request', path: '/led' }); } },
    circuit: { devices: [module, { id: 'ap', type: 'wifi-ap', ssid: 'lab', password: 'secret-pw' }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /serving 192\.168\.4\.2\r?\n.*request GET \/led HTTP\/1\.1\r?\n.*served/s);
  const [r] = result.devices.ap.state.requests;
  assert.equal(r.outcome, 'response'); assert.equal(r.status, 200); assert.equal(r.body, 'led on');
  assert.equal(result.devices.esp.state.unmodeled, 0);
});
