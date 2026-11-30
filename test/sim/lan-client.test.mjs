/**
 * [INPUT]: 虚拟 LAN 客户端、TCP/IP 编解码与电路校验；手动时钟，无真实网络。
 * [OUTPUT]: 固件服务器请求编码、响应/失败结局、分段与动作校验的离线证据。
 * [POS]: test/sim 的主动 HTTP 客户端协议回归。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createLanClient } from '../../src/sim/devices/net/lan-client.mjs';
import { ipBytes, ipv4Frame, parseFrame, parseTcp, PROTO, TCP_FLAG as F, tcpPayload } from '../../src/sim/devices/net/packets.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';

function peer(args = {}) {
  const frames = []; const events = []; const timers = []; let clock = 0;
  const station = { ip: '192.168.4.2', mac: '24:0a:c4:00:00:01' };
  const address = '198.51.100.20';
  const client = createLanClient({ address, hostMac: Buffer.alloc(6, 2), send: (f) => frames.push(parseTcp(parseFrame(f).ip.payload)), nowUs: () => clock, after: (us, fn) => { const t = [clock + us, fn]; timers.push(t); return () => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); }; }, emit: (kind, data) => events.push({ kind, data }) });
  client.request(args, station);
  const syn = frames[0]; let seq = 500;
  function receive(flags, data = '', ack = frames.at(-1).seq + frames.at(-1).data.length) {
    const payload = tcpPayload({ src: ipBytes(station.ip), dst: ipBytes(address), srcPort: args.port ?? 80, dstPort: syn.srcPort, seq, ack, flags, data: Buffer.from(data) });
    const rx = parseFrame(ipv4Frame({ srcMac: Buffer.alloc(6, 3), dstMac: Buffer.alloc(6, 2), src: ipBytes(station.ip), dst: ipBytes(address), proto: PROTO.TCP, payload }));
    assert.equal(client.onSegment(rx, parseTcp(payload), payload), true);
    seq += Buffer.byteLength(data) + ((flags & (F.SYN | F.FIN)) ? 1 : 0);
  }
  return { client, frames, events, receive, handshake() { receive(F.SYN | F.ACK, '', syn.seq + 1); }, timeout() { while (timers.length) { timers.sort((a, b) => a[0] - b[0]); const [us, fn] = timers.shift(); clock = us; fn(); } }, result: () => client.state()[0] };
}

test('HTTP client sends real TCP request bytes, Basic auth and UTF-8 body; records response once', () => {
  const p = peer({ id: 'echo', method: 'POST', path: '/echo?x=1', body: '中文', auth: { user: 'a', password: 'b' }, headers: { 'Content-Type': 'text/plain' }, bodyLimit: 2 });
  p.handshake();
  const request = Buffer.concat(p.frames.map((f) => f.data)).toString();
  assert.match(request, /^POST \/echo\?x=1 HTTP\/1.1\r\n/);
  assert.match(request, /Authorization: Basic YTpi\r\n/);
  assert.match(request, /Content-Length: 6\r\n/);
  assert.ok(request.endsWith('\r\n\r\n中文'));
  p.receive(F.ACK | F.PSH, 'HTTP/1.1 201 Created\r\nContent-Length: 5\r\nX-Test: yes\r\n\r\nhello');
  assert.deepEqual([p.result().outcome, p.result().status, p.result().body, p.result().bodyBytes, p.result().truncated], ['response', 201, 'he', 5, true]);
  p.receive(F.ACK | F.FIN);
  assert.equal(p.events.length, 1);
});

test('HTTP client reassembles split chunked responses and skips informational responses', () => {
  const p = peer(); p.handshake();
  p.receive(F.ACK | F.PSH, 'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\na');
  assert.equal(p.result().outcome, 'pending');
  p.receive(F.ACK | F.PSH, 'bc\r\n2\r\nde\r\n0\r\nX-End: yes\r\n\r\n');
  assert.deepEqual([p.result().status, p.result().body, p.result().outcome], [200, 'abcde', 'response']);
});

test('HTTP client reports refused, timeout, absent station and premature EOF without false success', () => {
  const refused = peer(); refused.receive(F.RST | F.ACK); assert.equal(refused.result().outcome, 'refused');
  const timeout = peer({ timeout: '2s' }); timeout.timeout(); assert.equal(timeout.result().outcome, 'timeout'); assert.equal(timeout.result().doneUs, 2000000);
  const incomplete = peer(); incomplete.handshake(); incomplete.receive(F.ACK | F.FIN, 'HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort'); assert.equal(incomplete.result().outcome, 'incomplete');
  const p = peer(); p.client.request({}, null); assert.equal(p.client.state()[1].outcome, 'no-station');
});

test('HTTP client rejects invalid chunk framing rather than publishing a successful response', () => {
  const p = peer(); p.handshake(); p.receive(F.ACK | F.FIN, 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n-1\r\nx\r\n0\r\n\r\n'); assert.equal(p.result().outcome, 'malformed');
});

test('wifi-ap request actions reject malformed input before running firmware', async () => {
  for (const args of [{ port: 0 }, { path: '/bad path' }, { host: 'example.com' }, { headers: { x: 'a\r\nb' } }, { timeout: -1 }, { body: {} }, { auth: { user: 'a:b', password: '' } }]) {
    await assert.rejects(loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap' }], stimuli: [{ at: 0, device: 'n', action: 'request', ...args }] }), { code: 'SIM_CIRCUIT_INVALID' });
  }
  const circuit = await loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap' }], stimuli: [{ at: 0, device: 'n', action: 'request', path: '/ok' }] });
  assert.equal(circuit.stimuli[0].action, 'request');
});
