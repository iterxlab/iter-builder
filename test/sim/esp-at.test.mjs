/**
 * [INPUT]: uart-harness 的真实 McuPort + 外设世界（esp-at 与 wifi-ap 同在电路里，引擎没有 wifi 能力：模组 provides wifi）；测试自己当 MCU 发 AT 命令行。
 * [OUTPUT]: esp-at 离线回归：上电 ready、模式未知计 unmodeled、CWJAP 找不到 AP（3）/ 口令错（2）/ 成功（WIFI CONNECTED、WIFI GOT IP）与 wifi-ap 看见站点、CIFSR、
 *           多连接 TCP 经虚拟 DNS 连 HTTP 主机（CONNECT、'>'、SEND OK、+IPD、对方关闭 CLOSED）、CIPDINFO、UDP 回显、域名查不到 DNS Fail、CIPSTATUS、
 *           CIPSERVER 接 wifi-ap 的 request（模组当 HTTP 服务器）、SSL 不应答计 unmodeled、AT+RST 回到 Flash 设置、UART_DEF 换波特率、透传与 +++、busy p...、
 *           模式 3 下 192.168.4.0/24 冲突计 unmodeled 与改 stationIp/gateway 后照常。
 * [POS]: test/sim 中无需工具链的 Wi-Fi AT 模组行为测试；取舍依据见 src/sim/devices/uart/esp-at.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const AP = { id: 'ap', type: 'wifi-ap', ssid: 'lab', password: 'secret-pw', dns: { 'api.lan': '10.0.0.5' }, http: { '/v': 'v=42' }, udpEcho: [7000] };

async function module(params = {}, ap = {}) {
  const h = await uartWorld([{ id: 'esp', type: 'esp-at', pins: { tx: 'TX', rx: 'RX' }, mode: 1, ...params }, { ...AP, ...ap }]);
  h.advance(1 * MS);
  const at = (line, ms = 20) => { h.send(`${line}\r\n`); h.advance(ms * MS); return h.text(); };
  return { ...h, at };
}

test('catalog: chips, provides wifi, factory baud', () => {
  const entry = describeDevices().find((d) => d.type === 'esp-at');
  assert.deepEqual(entry.chips, ['ESP8266EX', 'ESP-01', 'ESP-01S']);
  assert.equal(entry.params.baud.default, 115200);
  assert.equal(entry.params.mode.default, null);
});

test('power-up says ready; the factory Wi-Fi mode is unknown until the firmware sets it', async () => {
  const h = await uartWorld([{ id: 'esp', type: 'esp-at', pins: { tx: 'TX', rx: 'RX' } }, AP]);
  h.advance(1 * MS);
  assert.equal(h.text(), 'ready\r\n');
  h.send('ATE0\r\n'); h.advance(5 * MS);
  assert.equal(h.text(), 'ATE0\r\r\nOK\r\n', 'the LF after CR arrives when echo is already off');
  h.send('AT+CWJAP="lab","secret-pw"\r\n'); h.advance(5 * MS);
  assert.equal(h.text(), '', 'mode unknown: no answer');
  assert.equal(h.state('esp').unmodeled, 1);
  h.send('AT+CWMODE=1\r\n'); h.advance(5 * MS);
  assert.equal(h.text(), '\r\nOK\r\n');
});

test('CWJAP: unknown SSID 3, wrong password 2, then joined with a DHCP address the LAN sees', async () => {
  const m = await module();
  m.text(); m.at('ATE0');
  assert.equal(m.at('AT+CWJAP_CUR="other","secret-pw"'), '\r\n+CWJAP_CUR:3\r\n\r\nFAIL\r\n');
  assert.equal(m.at('AT+CWJAP_CUR="lab","nope"'), '\r\n+CWJAP_CUR:2\r\n\r\nFAIL\r\n');
  assert.equal(m.at('AT+CWJAP_CUR="lab","secret-pw"'), 'WIFI CONNECTED\r\nWIFI GOT IP\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CIFSR'), '\r\n+CIFSR:STAIP,"192.168.4.2"\r\n\r\n+CIFSR:STAMAC,"18:fe:35:98:d3:7b"\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CIPSTATUS'), '\r\nSTATUS:2\r\n\r\nOK\r\n');
  assert.deepEqual(m.state('ap').station, { mac: '18:fe:35:98:d3:7b', ip: '192.168.4.2' }, 'gratuitous ARP announced the station');
  assert.equal(m.state('esp').connected, true);
  assert.equal(m.at('AT+CWQAP'), 'WIFI DISCONNECT\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CIPSTATUS'), '\r\nSTATUS:5\r\n\r\nOK\r\n');
});

test('TCP through the virtual DNS to the HTTP host: CONNECT, prompt, SEND OK, +IPD and the host closing', async () => {
  const m = await module();
  m.text(); m.at('ATE0');
  m.at('AT+CWJAP="lab","secret-pw"');
  assert.equal(m.at('AT+CIPMUX=1'), '\r\nOK\r\n');
  assert.equal(m.at('AT+CIPSTART=0,"TCP","api.lan",80'), '0,CONNECT\r\n\r\nOK\r\n');
  const req = 'GET /v HTTP/1.1\r\nHost: api.lan\r\n\r\n';
  assert.equal(m.at(`AT+CIPSEND=0,${req.length}`), '\r\nOK\r\n>');
  m.send(req); m.advance(30 * MS);
  const out = m.text();
  const body = 'HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nv=42';
  assert.equal(out, `\r\nSEND OK\r\n\r\n+IPD,0,${body.length}:${body}0,CLOSED\r\n`);
  const ap = m.state('ap');
  assert.deepEqual(ap.http.map((r) => [r.path, r.status]), [['/v', 200]]);
  assert.deepEqual(ap.connections.map((c) => [c.to, c.name, c.outcome]), [['10.0.0.5:80', 'api.lan', 'http']]);
  assert.deepEqual(ap.dns.map((d) => [d.name, d.answer]), [['api.lan', '10.0.0.5']]);
  const s = m.state('esp');
  assert.equal(s.bytesSent, req.length); assert.equal(s.bytesReceived, body.length); assert.equal(s.links, 0);
  assert.equal(m.at('AT+CIPSTATUS'), '\r\nSTATUS:4\r\n\r\nOK\r\n', 'connections were made and are all closed');
});

test('CIPDINFO shows the sender; UDP echo; unknown names are DNS Fail; refused TCP is ERROR', async () => {
  const m = await module();
  m.text(); m.at('ATE0'); m.at('AT+CWJAP="lab","secret-pw"');
  m.at('AT+CIPDINFO=1');
  assert.equal(m.at('AT+CIPSTART="UDP","10.0.0.9",7000,4444,0'), 'CONNECT\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CIPSTATUS'), '\r\nSTATUS:3\r\n\r\n+CIPSTATUS:0,"UDP","10.0.0.9",7000,4444,0\r\n\r\nOK\r\n');
  m.at('AT+CIPSEND=5');
  m.send('hello'); m.advance(20 * MS);
  assert.equal(m.text(), '\r\nSEND OK\r\n\r\n+IPD,5,10.0.0.9,7000:hello');
  assert.equal(m.at('AT+CIPCLOSE'), 'CLOSED\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CIPSTART="TCP","nowhere.lan",80'), '\r\nDNS Fail\r\n\r\nERROR\r\n');
  const h = await module({}, { http: {} });
  h.text(); h.at('ATE0'); h.at('AT+CWJAP="lab","secret-pw"');
  assert.equal(h.at('AT+CIPSTART="TCP","10.0.0.5",80'), '\r\nERROR\r\n', 'no HTTP host declared: the SYN is reset');
});

test('CIPSERVER answers the LAN computer: the firmware serves a page to a wifi-ap request', async () => {
  const m = await module();
  m.text(); m.at('ATE0'); m.at('AT+CWJAP="lab","secret-pw"');
  m.at('AT+CIPMUX=1');
  assert.equal(m.at('AT+CIPSERVER=1,80'), '\r\nOK\r\n');
  m.act({ device: 'ap', action: 'request', path: '/led' });
  m.advance(30 * MS);
  const got = m.text();
  assert.match(got, /^0,CONNECT\r\n\r\n\+IPD,0,\d+:GET \/led HTTP\/1\.1\r\n/);
  /* 没有 Content-Length：正文到连接关闭为止，固件 CIPCLOSE 先关（模组发 FIN，客户端回 FIN 后 CLOSED） */
  const page = 'HTTP/1.1 200 OK\r\n\r\nok';
  m.at(`AT+CIPSEND=0,${page.length}`);
  m.send(page); m.advance(20 * MS);
  assert.equal(m.text(), '\r\nSEND OK\r\n');
  assert.equal(m.at('AT+CIPCLOSE=0'), '0,CLOSED\r\n\r\nOK\r\n');
  const [r] = m.state('ap').requests;
  assert.equal(r.outcome, 'response'); assert.equal(r.status, 200); assert.equal(r.body, 'ok');
});

test('SSL is not faked: no answer, unmodeled, target recorded', async () => {
  const m = await module();
  m.text(); m.at('ATE0'); m.at('AT+CWJAP="lab","secret-pw"');
  assert.equal(m.at('AT+CIPSTART="SSL","api.lan",443'), '');
  const s = m.state('esp');
  assert.equal(s.unmodeled, 1); assert.deepEqual(s.tls.map((t) => t.to), ['api.lan:443']);
});

test('AT+RST returns to flash settings; UART_DEF changes the baud after OK and survives the restart', async () => {
  const m = await module();
  m.text(); m.at('ATE0'); m.at('AT+CWJAP_DEF="lab","secret-pw"'); m.at('AT+CIPMUX=1');
  assert.equal(m.at('AT+UART_DEF=9600,8,1,0,0', 20), '\r\nOK\r\n');
  assert.equal(m.state('esp').baud, 9600);
  assert.equal(m.at('AT+RST', 200), '\r\nOK\r\nready\r\nWIFI CONNECTED\r\nWIFI GOT IP\r\n', 'saved AP + auto-connect on boot');
  const s = m.state('esp');
  assert.equal(s.baud, 9600); assert.equal(s.settings.mux, 0); assert.equal(s.settings.echo, true); assert.equal(s.connected, true);
});

test('passthrough: CIPMODE=1 + CIPSEND, packets on a 20 ms gap, "+++" alone returns to commands', async () => {
  const m = await module({}, { udpEcho: [7000] });
  m.text(); m.at('ATE0'); m.at('AT+CWJAP="lab","secret-pw"');
  m.at('AT+CIPSTART="UDP","10.0.0.9",7000');
  assert.equal(m.at('AT+CIPMODE=1'), '\r\nOK\r\n');
  assert.equal(m.at('AT+CIPSEND'), '\r\nOK\r\n>');
  m.send('abc'); m.advance(10 * MS);
  assert.equal(m.state('ap').udp.length, 0, 'still inside the 20 ms gap');
  m.advance(15 * MS);
  assert.equal(m.text(), 'abc', 'echo comes back raw, no +IPD');
  m.send('+++'); m.advance(30 * MS);
  assert.equal(m.at('AT'), '\r\nOK\r\n');
  assert.deepEqual(m.state('ap').udp.map((u) => Buffer.from(u.data, 'base64').toString()), ['abc']);
});

test('a command line while another is executing gets busy p...', async () => {
  const m = await module();
  m.text(); m.at('ATE0'); m.at('AT+CWJAP="lab","secret-pw"');
  m.send('AT+CIPSTART="TCP","api.lan",80\r\nAT\r\n'); m.advance(5 * MS);
  assert.match(m.text(), /busy p\.\.\./);
});

test('mode 3: softAP and station share 192.168.4.0/24 (ESP-FAQ) unless the LAN is moved', async () => {
  const m = await module({ mode: 3 });
  m.text(); m.at('ATE0'); m.at('AT+CWJAP="lab","secret-pw"');
  assert.equal(m.at('AT+CIPSTART="TCP","api.lan",80'), '');
  assert.equal(m.state('esp').unmodeled, 1);
  const n = await module({ mode: 3 }, { stationIp: '192.168.1.20', gateway: '192.168.1.1' });
  n.text(); n.at('ATE0'); n.at('AT+CWJAP="lab","secret-pw"');
  assert.equal(n.at('AT+CIFSR'), '\r\n+CIFSR:APIP,"192.168.4.1"\r\n\r\n+CIFSR:APMAC,"1a:fe:35:98:d3:7b"\r\n\r\n+CIFSR:STAIP,"192.168.1.20"\r\n\r\n+CIFSR:STAMAC,"18:fe:35:98:d3:7b"\r\n\r\nOK\r\n');
  assert.equal(n.at('AT+CIPSTART="TCP","api.lan",80'), 'CONNECT\r\n\r\nOK\r\n');
});
