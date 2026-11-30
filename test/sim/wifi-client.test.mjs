/**
 * [INPUT]: wifi-client 设备、esp/softap-peer、esp/hostlink 的 n / m 帧与 DHCP / TCP/IP 编解码；手动时钟的假 ESP 端口，脚本化的“固件”（DHCP 服务器、ARP、HTTP 服务器按 RFC 应答），无固件、无工具链、无网络。
 * [OUTPUT]: 虚拟手机的离线证据：关联只认固件驱动报告的握手结果且 SSID 必须相同（ssid-mismatch / wrong-password / auth-unsupported / no-ap 原因如实）；
 *           地址只来自固件的 DHCP 应答（DISCOVER → OFFER → REQUEST → ACK，没应答按 4 s 起加倍重发）；请求先 ARP 再 TCP，结局 response / not-associated / no-lease；
 *           固件重启或软 AP 停止时离开网络、在途请求 reset；断电离开、来电重新租地址；hostlink 的 n 帧分块拼帧、m 帧回复首字节 0/1/2。
 * [POS]: test/sim 的固件软 AP 虚拟手机协议回归（npm test 必跑）；真实固件端到端见 softap-client.firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DHCP } from '../../src/sim/devices/net/dhcp.mjs';
import { arpFrame, ETH, ipBytes, ipText, ipv4Frame, parseFrame, parseTcp, parseUdp, PROTO, TCP_FLAG as F, tcpPayload, udpPayload } from '../../src/sim/devices/net/packets.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const AP_MAC = Buffer.from([0x24, 0x0a, 0xc4, 0, 0, 2]);
const PHONE = '02:e5:00:00:00:02';
const AP_IP = '192.168.4.1';
const mac = (t) => Buffer.from(t.split(':').map((h) => parseInt(h, 16)));

/* 固件那边的 DHCP 服务器回的报文（BOOTREPLY，RFC 2131 §4.3.1）：选项 53 类型、54 服务器、51 租期、1 掩码、3 路由器、6 DNS */
function serverReply(type, request, yiaddr) {
  const m = Buffer.alloc(240);
  m[0] = 2; m[1] = 1; m[2] = 6; request.copy(m, 4, 4, 8); request.copy(m, 28, 28, 34); ipBytes(yiaddr).copy(m, 16); m.writeUInt32BE(0x63825363, 236);
  const ip = (t) => [...ipBytes(t)];
  const opts = Buffer.from([53, 1, type, 54, 4, ...ip(AP_IP), 51, 4, 0, 0, 0x1c, 0x20, 1, 4, 255, 255, 255, 0, 3, 4, ...ip(AP_IP), 6, 4, ...ip(AP_IP), 255]);
  const data = Buffer.concat([m, opts]);
  return ipv4Frame({ dstMac: Buffer.alloc(6, 0xff), srcMac: AP_MAC, src: ipBytes(AP_IP), dst: ipBytes('255.255.255.255'), proto: PROTO.UDP,
    payload: udpPayload({ src: ipBytes(AP_IP), dst: ipBytes('255.255.255.255'), srcPort: 67, dstPort: 68, data }) });
}

/* 脚本化的固件：从 port.softAp 取虚拟手机的帧（替身 m 帧那条路），按协议应答，应答经 hostlink 的 n 帧回来（与替身发出的分块一样） */
async function bench({ ssid = 'car-ap', password = 'car-pass-1', dhcpSilent = false, response = 'ok' } = {}) {
  let t = 0; const replies = []; const seen = [];
  const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: (b) => replies.push(Buffer.from(b).toString('ascii')), onConsole: () => {} });
  port.powered = true;
  const events = [];
  const circuit = await loadCircuit({ devices: [{ id: 'phone', type: 'wifi-client', ssid, password }] });
  const w = createWorld({ circuit, port, onEvent: (e) => events.push(e) });
  /* 替身的 n 帧：每 200 字节一块，末块标志 1 */
  const fromFirmware = (frame) => {
    for (let at = 0; at < frame.length; at += 200) {
      const chunk = frame.subarray(at, at + 200);
      hostlink.feed(`\x1en${Buffer.concat([Buffer.from([at + 200 >= frame.length ? 1 : 0]), chunk]).toString('hex')}\n`);
    }
  };
  const tcp = { iss: 7000, rcv: 0, port: 0, data: '' };
  const firmware = (frame) => {
    const rx = parseFrame(frame); seen.push(rx);
    if (rx.type === ETH.ARP && rx.arp.op === 1 && ipText(rx.arp.targetIp) === AP_IP) {
      fromFirmware(arpFrame({ op: 2, senderMac: AP_MAC, senderIp: ipBytes(AP_IP), targetMac: frame.subarray(6, 12), targetIp: rx.arp.senderIp }));
      return;
    }
    if (!rx.ip) return;
    if (rx.ip.proto === PROTO.UDP) {
      const d = parseUdp(rx.ip.payload);
      if (d.dstPort !== 67 || dhcpSilent) return;
      const type = d.data[242];
      if (type === DHCP.DISCOVER) fromFirmware(serverReply(DHCP.OFFER, d.data, '192.168.4.2'));
      if (type === DHCP.REQUEST) fromFirmware(serverReply(DHCP.ACK, d.data, '192.168.4.2'));
      return;
    }
    if (rx.ip.proto !== PROTO.TCP) return;
    const seg = parseTcp(rx.ip.payload);
    const out = (flags, data = '') => fromFirmware(ipv4Frame({ dstMac: rx.srcMac, srcMac: AP_MAC, src: rx.ip.dst, dst: rx.ip.src, proto: PROTO.TCP,
      payload: tcpPayload({ src: rx.ip.dst, dst: rx.ip.src, srcPort: 80, dstPort: seg.srcPort, seq: tcp.iss, ack: tcp.rcv, flags, data: Buffer.from(data), mss: flags & F.SYN ? 1436 : null }) }));
    if (seg.flags & F.SYN) { tcp.rcv = seg.seq + 1; tcp.port = seg.srcPort; out(F.SYN | F.ACK); tcp.iss++; return; }
    if (seg.data.length) {
      tcp.rcv = seg.seq + seg.data.length; tcp.data += seg.data.toString();
      if (tcp.data.endsWith('\r\n\r\n')) { const body = `HTTP/1.1 200 OK\r\nContent-Length: ${response.length}\r\nConnection: close\r\n\r\n${response}`; out(F.ACK | F.PSH | F.FIN, body); tcp.iss += body.length + 1; }
    }
  };
  /* 替身的轮询：m 帧的回复首字节 0 / 1 / 2 */
  const pumpFirmware = () => {
    for (;;) {
      replies.length = 0; hostlink.feed('\x1em\n');
      const bytes = Buffer.from(replies.join('').replace(/[\x1e\n]/g, ''), 'hex');
      if (bytes[0] !== 2) return bytes[0];
      firmware(bytes.subarray(1));
    }
  };
  const advance = (us) => {
    const end = t + us;
    while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); w.pump(); pumpFirmware(); }
    t = end; w.pump(); pumpFirmware();
  };
  /* 固件驱动的事实（V 帧：0 凭据、5 AP 启动、6 站点握手完成、7 AP 停止、8 站点离开） */
  const v = (bytes) => hostlink.feed(`\x1eV${Buffer.from(bytes).toString('hex')}\n`);
  const apUp = ({ apSsid = 'car-ap', apPass = 'car-pass-1', auth = 3 } = {}) => {
    v([0, 1, auth, apSsid.length, ...Buffer.from(apSsid), apPass.length, ...Buffer.from(apPass), 0]); v([5]);
  };
  const joined = () => v([6, ...mac(PHONE)]);
  const state = () => w.report().phone.state;
  return { port, w, v, apUp, joined, advance, state, events, seen, pumpFirmware, send: (s) => w.send(s) };
}

test('wifi-client: associates only on the driver handshake event, leases its address from the firmware DHCP server, then ARP + TCP + HTTP', async () => {
  const b = await bench();
  b.send({ device: 'phone', action: 'request', path: '/early' }); b.w.pump();
  assert.equal(b.state().requests[0].outcome, 'not-associated');
  b.apUp(); b.advance(1000);
  assert.equal(b.state().associated, false);
  assert.equal(b.state().association.reason, 'not-yet', 'the AP is up but the driver has not reported a completed handshake');
  b.joined(); b.advance(1000);
  const s = b.state();
  assert.equal(s.associated, true); assert.equal(s.mac, PHONE);
  assert.deepEqual(s.dhcp.map((e) => `${e.dir}:${e.type}`), ['out:discover', 'in:offer', 'out:request', 'in:ack']);
  assert.deepEqual([s.lease.ip, s.lease.server, s.lease.gateway, s.lease.netmask, s.lease.leaseSeconds], ['192.168.4.2', AP_IP, AP_IP, '255.255.255.0', 7200]);
  b.send({ device: 'phone', action: 'request', path: '/control?cmd=forward' }); b.advance(10_000);
  const r = b.state().requests[1];
  assert.deepEqual([r.outcome, r.status, r.body, r.to], ['response', 200, 'ok', `${AP_IP}:80`]);
  /* 先 ARP 问固件的地址，SYN 发给 ARP 应答里的 MAC，源 MAC 是关联的站点 */
  const arp = b.seen.find((x) => x.type === ETH.ARP); const syn = b.seen.find((x) => x.ip?.proto === PROTO.TCP);
  assert.ok(b.seen.indexOf(arp) < b.seen.indexOf(syn));
  assert.deepEqual([[...syn.dstMac].join(), [...syn.srcMac].join(), ipText(syn.ip.src)], [[...AP_MAC].join(), [...mac(PHONE)].join(), '192.168.4.2']);
  assert.ok(b.events.some((e) => e.kind === 'association' && e.data.associated));
  assert.ok(b.events.some((e) => e.kind === 'lease' && e.data.ip === '192.168.4.2'));
});

test('wifi-client: SSID must match the firmware soft AP; wrong passphrase and WPA3-only APs are reported, never associated', async () => {
  const other = await bench({ ssid: 'not-the-car' });
  other.apUp(); other.joined(); other.advance(1000);
  assert.deepEqual([other.state().associated, other.state().association.reason, other.state().dhcp.length], [false, 'ssid-mismatch', 0]);
  other.send({ device: 'phone', action: 'request' }); other.w.pump();
  assert.equal(other.state().requests[0].outcome, 'not-associated');

  const wrong = await bench({ password: 'wrong-pass-9' });
  wrong.apUp(); wrong.advance(1000);
  assert.deepEqual([wrong.state().associated, wrong.state().association.reason], [false, 'wrong-password']);

  const wpa3 = await bench();
  wpa3.apUp({ auth: 6 }); wpa3.advance(1000);
  assert.equal(wpa3.state().association.reason, 'auth-unsupported');

  const none = await bench();
  none.advance(1000);
  assert.deepEqual([none.state().association.reason, none.state().association.ap], ['no-ap', null]);
});

test('wifi-client: without a DHCP answer there is no address; DISCOVER is retransmitted at 4 s, 8 s, ...', async () => {
  const b = await bench({ dhcpSilent: true });
  b.apUp(); b.joined(); b.advance(13_000_000);
  assert.deepEqual(b.state().dhcp.map((e) => e.at), [0, 4_000_000, 12_000_000]);
  b.send({ device: 'phone', action: 'request' }); b.w.pump();
  assert.equal(b.state().requests[0].outcome, 'no-lease');
  assert.equal(b.state().lease, null);
});

test('wifi-client: firmware restart, AP stop, station-left and phone power-off all leave the network; power-on leases again', async () => {
  const b = await bench();
  b.apUp(); b.joined(); b.advance(1000);
  assert.equal(b.state().associated, true);
  b.v([8, ...mac(PHONE)]); b.advance(1000);
  assert.deepEqual([b.state().associated, b.state().lease], [false, null]);
  b.joined(); b.advance(1000);
  assert.equal(b.state().associated, true);
  b.v([7]); b.advance(1000);
  assert.deepEqual([b.state().associated, b.state().association.reason], [false, 'no-ap']);
  b.apUp(); b.joined(); b.advance(1000);
  b.send({ device: 'phone', power: false }); b.advance(1000);
  assert.deepEqual([b.state().associated, b.state().association.reason], [false, 'powered-off']);
  b.send({ device: 'phone', power: true }); b.advance(1000);
  assert.equal(b.state().associated, true);
  assert.equal(b.state().dhcp.filter((e) => e.type === 'ack').length, 4, 'each association leases again');
  b.port.softAp.reset(); b.advance(1000);
  assert.deepEqual([b.state().associated, b.state().association.reason], [false, 'no-ap']);
});

test('soft AP link: m answers 0 without a phone, 1 when idle, 2 + frame; n chunks are joined and unicast to an unjoined station is dropped', async () => {
  let t = 0; const replies = [];
  const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: (b) => replies.push(Buffer.from(b).toString('ascii')), onConsole: () => {} });
  const poll = () => { replies.length = 0; hostlink.feed('\x1em\n'); return Buffer.from(replies.join('').replace(/[\x1e\n]/g, ''), 'hex'); };
  assert.deepEqual([...poll()], [0]);
  const got = [];
  const link = port.softAp.attach({ config: { ssid: 's', password: '' }, onFrame: (f) => got.push(f), onChange: () => {} });
  assert.deepEqual([...poll()], [1]);
  link.send(Buffer.from([1, 2, 3])); assert.deepEqual([...poll()], [2, 1, 2, 3]);
  const unicast = Buffer.concat([mac(PHONE), AP_MAC, Buffer.alloc(300, 7)]);
  const feed = (f) => { hostlink.feed(`\x1en00${f.subarray(0, 200).toString('hex')}\n`); hostlink.feed(`\x1en01${f.subarray(200).toString('hex')}\n`); };
  feed(unicast); assert.equal(got.length, 0, 'not to a station that completed the handshake');
  port.softAp.radio({ kind: 'joined', mac: PHONE });
  feed(unicast); assert.deepEqual(got.map((f) => f.length), [312]);
  assert.deepEqual(got[0], unicast);
  assert.throws(() => port.softAp.attach({ config: {}, onFrame() {}, onChange() {} }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('wifi-client: ssid, passphrase and hostname are checked before the firmware starts', async () => {
  await assert.rejects(loadCircuit({ devices: [{ id: 'p', type: 'wifi-client' }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'p', type: 'wifi-client', ssid: 'a', password: 'short' }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'p', type: 'wifi-client', ssid: 'x'.repeat(33) }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'p', type: 'wifi-client', ssid: 'a', hostname: 'bad name' }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'p', type: 'wifi-client', ssid: 'a' }], stimuli: [{ at: 0, device: 'p', action: 'request', path: 'no-slash' }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await loadCircuit({ devices: [{ id: 'p', type: 'wifi-client', ssid: 'a', password: '' }] });
  await loadCircuit({ devices: [{ id: 'q', type: 'wifi-client', ssid: 'b', password: '12345678' }] });
});
