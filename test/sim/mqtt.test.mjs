/**
 * [INPUT]: MQTT 报文编解码、broker 会话状态机、wifi-ap 的 broker 端口 TCP 与电路校验；手动时钟，无真实网络。
 * [OUTPUT]: 离线证据：MQTT 3.1.1 报文格式与违规判定（剩余长度、保留标志、UTF-8、主题名/过滤器 §4.7）、CONNECT/CONNACK（认证、协议级别、客户端标识、会话恢复、接管）、
 *           保活 1.5 倍超时、SUBSCRIBE 通配符与授予 QoS、QoS 0/1/2 两个方向、保留消息、遗嘱、历史上限；虚拟局域网上 broker 端口的建连、按窗口分段、域名解析、
 *           TLS 如实拒绝、mqtt-publish 动作与参数校验，没声明 broker 时行为不变。
 * [POS]: test/sim 的虚拟 MQTT broker 协议回归。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ackPacket, connectPacket, decodePacket, decodeServerPacket, disconnect, encodeLength, PACKET, pingreq, publishPacket, subscribePacket, topicFilterProblem, topicMatches, topicNameProblem, unsubscribePacket,
} from '../../src/sim/devices/net/mqtt-codec.mjs';
import { createBroker, MQTT_DEFAULTS, mqttParam, mqttProblem, payloadView } from '../../src/sim/devices/net/mqtt-broker.mjs';
import { ipBytes, ipv4Frame, parseFrame, parseTcp, parseUdp, PROTO, TCP_FLAG as F, tcpPayload, udpPayload } from '../../src/sim/devices/net/packets.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

/* ---------------- 编解码 ---------------- */
test('Remaining Length round-trips at every byte-count boundary and a fifth length byte is malformed (§2.2.3)', () => {
  for (const n of [0, 127, 128, 16383, 16384, 2097151, 2097152, 268435455]) {
    const encoded = encodeLength(n);
    assert.equal(encoded.length, n < 128 ? 1 : n < 16384 ? 2 : n < 2097152 ? 3 : 4, String(n));
    if (n > 0) assert.equal(decodePacket(Buffer.concat([Buffer.from([0x30]), encoded])), null, 'a body that has not arrived is incomplete, not an error');
  }
  assert.deepEqual(decodePacket(Buffer.from([0xc0, 0x00])).packet, { type: PACKET.PINGREQ });
  assert.equal(decodePacket(Buffer.from([0xc0, 0xff, 0xff, 0xff, 0xff, 0x01])).section, '§2.2.3');
  assert.throws(() => encodeLength(268435456), RangeError);
});

test('CONNECT decodes every field and rejects what §3.1.2 forbids', () => {
  const bytes = connectPacket({ clientId: 'esp-1', cleanSession: false, keepAlive: 15, will: { topic: 'dev/esp-1/status', payload: 'offline', qos: 1, retain: true }, username: 'u', password: 'p' });
  const { packet, length } = decodePacket(bytes);
  assert.equal(length, bytes.length);
  assert.deepEqual({ ...packet, will: { ...packet.will, payload: packet.will.payload.toString() }, password: packet.password.toString() }, {
    type: PACKET.CONNECT, protocolName: 'MQTT', level: 4, protocol: 'mqtt-3.1.1', cleanSession: false, keepAlive: 15, clientId: 'esp-1',
    will: { topic: 'dev/esp-1/status', payload: 'offline', qos: 1, retain: true }, username: 'u', password: 'p',
  });
  assert.equal(decodePacket(connectPacket({ protocolName: 'MQIsdp', level: 3, clientId: 'x' })).packet.protocol, 'mqtt-3.1');
  assert.deepEqual(decodePacket(connectPacket({ level: 5, clientId: 'x' })).packet.unsupportedLevel, true);
  const flagsAt = 2 + 6 + 1; // 固定头 2 + 协议名 6 + 级别 1
  const reserved = Buffer.from(connectPacket({ clientId: 'x' })); reserved[flagsAt] |= 1;
  assert.equal(decodePacket(reserved).section, '§3.1.2.3');
  const passwordOnly = Buffer.from(connectPacket({ clientId: 'x' })); passwordOnly[flagsAt] |= 0x40;
  assert.equal(decodePacket(passwordOnly).section, '§3.1.2.9');
  const willQos3 = Buffer.from(connectPacket({ clientId: 'x', will: { topic: 't', payload: '', qos: 1, retain: false } })); willQos3[flagsAt] |= 0x18;
  assert.equal(decodePacket(willQos3).section, '§3.1.2.6');
  assert.match(decodePacket(connectPacket({ protocolName: 'HTTP', clientId: 'x' })).violation, /not MQTT/);
  const nul = Buffer.from(connectPacket({ clientId: 'a\u0000b' }));
  assert.equal(decodePacket(nul).section, '§1.5.3');
});

test('PUBLISH, SUBSCRIBE and acknowledgements follow their fixed-header and field rules', () => {
  const qos1 = decodePacket(publishPacket({ topic: 'a/b', payload: Buffer.from('hi'), qos: 1, retain: true, packetId: 7 })).packet;
  assert.deepEqual({ ...qos1, payload: qos1.payload.toString() }, { type: PACKET.PUBLISH, dup: false, qos: 1, retain: true, topic: 'a/b', packetId: 7, payload: 'hi' });
  assert.equal(decodePacket(publishPacket({ topic: 'a/+', payload: Buffer.alloc(0), qos: 0, retain: false })).section, '§3.3.2.1');
  const qos3 = Buffer.from(publishPacket({ topic: 'a', payload: Buffer.alloc(0), qos: 0, retain: false })); qos3[0] |= 6;
  assert.equal(decodePacket(qos3).section, '§3.3.1.2');
  assert.equal(decodePacket(publishPacket({ topic: 'a', payload: Buffer.alloc(0), qos: 0, retain: false, dup: true })).section, '§3.3.1.1');
  assert.deepEqual(decodePacket(subscribePacket(3, [{ filter: 'a/#', qos: 2 }, { filter: '+', qos: 0 }])).packet, { type: PACKET.SUBSCRIBE, packetId: 3, filters: [{ filter: 'a/#', qos: 2 }, { filter: '+', qos: 0 }] });
  const badFlags = Buffer.from(subscribePacket(3, [{ filter: 'a', qos: 0 }])); badFlags[0] = 0x80;
  assert.equal(decodePacket(badFlags).section, '§2.2.2');
  assert.equal(decodePacket(subscribePacket(3, [{ filter: 'a', qos: 3 }])).section, '§3.8.3.1');
  assert.deepEqual(decodePacket(unsubscribePacket(4, ['a', 'b'])).packet, { type: PACKET.UNSUBSCRIBE, packetId: 4, filters: ['a', 'b'] });
  assert.deepEqual(decodePacket(ackPacket(PACKET.PUBREL, 9)).packet, { type: PACKET.PUBREL, packetId: 9 });
  assert.equal(decodePacket(Buffer.from([0x60, 2, 0, 9])).section, '§2.2.2', 'PUBREL must carry flags 0010');
  assert.match(decodePacket(Buffer.from([0x20, 2, 0, 0])).violation, /must not send CONNACK/);
});

test('topic names and filters follow §4.7: wildcard placement, levels, and $-topics', () => {
  for (const f of ['sport/tennis/player1/#', 'sport/#', '#', '+', '+/tennis/#', 'sport/+/player1', '/+', '+/+']) assert.equal(topicFilterProblem(f), null, f);
  for (const f of ['sport/tennis#', 'sport/tennis/#/ranking', 'sport+', '']) assert.ok(topicFilterProblem(f), f);
  for (const n of ['a/+', '#', '']) assert.ok(topicNameProblem(n), n);
  const cases = [
    ['sport/tennis/player1/#', 'sport/tennis/player1', true], ['sport/tennis/player1/#', 'sport/tennis/player1/score/wimbledon', true], ['sport/#', 'sport', true],
    ['sport/+', 'sport', false], ['sport/+', 'sport/', true], ['+/+', '/finance', true], ['/+', '/finance', true], ['+', '/finance', false],
    ['sport/+/player1', 'sport/tennis/player1', true], ['#', '$SYS/x', false], ['+/monitor/Clients', '$SYS/monitor/Clients', false], ['$SYS/#', '$SYS/x', true],
    ['a/b', 'a/b', true], ['a/b', 'a/B', false],
  ];
  for (const [filter, name, want] of cases) assert.equal(topicMatches(filter, name), want, `${filter} ~ ${name}`);
});

test('payloads are reported as UTF-8 text when they are, base64 when binary, truncated on a character boundary', () => {
  assert.deepEqual(payloadView(Buffer.from('温度=21'), 100), { payload: '温度=21', bytes: 9, truncated: false });
  assert.deepEqual(payloadView(Buffer.from('温度'), 4), { payload: '温', bytes: 6, truncated: true });
  assert.deepEqual(payloadView(Buffer.from([0xff, 0x00, 0x01]), 2), { payload: null, base64: Buffer.from([0xff, 0x00]).toString('base64'), bytes: 3, truncated: true });
});

/* ---------------- broker 状态机 ---------------- */
function rig(overrides = {}) {
  let now = 0; const timers = []; const events = [];
  const config = mqttParam.parse(overrides);
  assert.equal(mqttProblem(config), null);
  const broker = createBroker({ config, nowUs: () => now, after: (us, fn) => timers.push({ at: now + us, fn }), emit: (kind, data) => events.push({ kind, data }), mark: () => {} });
  const advance = (us) => {
    const end = now + us;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > end) break;
      const t = timers.shift(); now = t.at; t.fn();
    }
    now = end;
  };
  const client = (connect) => {
    const c = { out: Buffer.alloc(0), closed: false };
    c.session = broker.accept({ write: (b) => { assert.equal(c.closed, false, 'nothing is written after close'); c.out = Buffer.concat([c.out, b]); }, close: () => { c.closed = true; } });
    c.send = (bytes) => c.session.data(bytes);
    c.take = () => {
      const got = [];
      for (let d = decodeServerPacket(c.out); d; d = decodeServerPacket(c.out)) { got.push(d.packet); c.out = c.out.subarray(d.length); }
      return got;
    };
    if (connect) c.send(connectPacket(connect));
    return c;
  };
  return { broker, client, advance, events, state: () => broker.state() };
}
const text = (p) => ({ ...p, payload: p.payload.toString() });

test('CONNECT is accepted with CONNACK 0; declared users, protocol level and client identifier are checked per §3.1–3.2', () => {
  const r = rig({ users: { alice: 'pw' } });
  const ok = r.client({ clientId: 'a', username: 'alice', password: 'pw' });
  assert.deepEqual(ok.take(), [{ type: PACKET.CONNACK, sessionPresent: false, returnCode: 0 }]);
  const noUser = r.client({ clientId: 'b' });
  assert.deepEqual([noUser.take()[0].returnCode, noUser.closed], [5, true]);
  const badPw = r.client({ clientId: 'c', username: 'alice', password: 'nope' });
  assert.deepEqual([badPw.take()[0].returnCode, badPw.closed], [4, true]);
  const v5 = r.client({ clientId: 'd', level: 5 });
  assert.deepEqual([v5.take()[0].returnCode, v5.closed], [1, true]);
  assert.deepEqual(r.state().connects.map((c) => [c.clientId, c.protocol, c.returnCode, c.accepted]), [['a', 'mqtt-3.1.1', 0, true], ['b', 'mqtt-3.1.1', 5, false], ['c', 'mqtt-3.1.1', 4, false], [null, 'mqtt-5.0', 1, false]], 'a 5.0 CONNECT is read only up to its level: the rest of its format differs');
  assert.match(r.state().connects[3].reason, /MQTT 5\.0/);
  assert.deepEqual(r.state().clients.map((c) => [c.clientId, c.connected, c.user]), [['a', true, 'alice']]);
  assert.ok(!JSON.stringify(r.state()).includes('"pw"'), 'passwords never reach the result');

  const anon = rig();
  const empty = anon.client({ clientId: '', cleanSession: false });
  assert.deepEqual([empty.take()[0].returnCode, empty.closed], [2, true], 'zero-length id needs clean session (MQTT-3.1.3-8)');
  const assigned = anon.client({ clientId: '' });
  assert.equal(assigned.take()[0].returnCode, 0);
  assert.deepEqual(anon.state().connects.at(-1), { ...anon.state().connects.at(-1), clientId: 'iterb-auto-1', assigned: true });
  const v31 = anon.client({ protocolName: 'MQIsdp', level: 3, clientId: 'x'.repeat(24) });
  assert.equal(v31.take()[0].returnCode, 2, 'MQTT 3.1 identifiers are 1..23 characters');
});

test('the first packet must be CONNECT and a second CONNECT is a violation; both close the connection (§3.1)', () => {
  const r = rig();
  const early = r.client(); early.send(pingreq());
  assert.equal(early.closed, true);
  const twice = r.client({ clientId: 'a' }); twice.send(connectPacket({ clientId: 'a' }));
  assert.equal(twice.closed, true);
  assert.deepEqual(r.state().violations.map((v) => [v.clientId, v.section]), [[null, '§3.1'], ['a', '§3.1']]);
  assert.equal(r.state().clients[0].disconnect, 'protocol-error');
});

test('SUBSCRIBE grants the requested QoS, rejects an invalid filter with 0x80, and wildcards route publications once at the highest matching QoS', () => {
  const r = rig();
  const sub = r.client({ clientId: 'sub' }); sub.take();
  sub.send(subscribePacket(1, [{ filter: 'home/+/temp', qos: 0 }, { filter: 'home/#', qos: 1 }, { filter: 'bad#', qos: 0 }]));
  assert.deepEqual(sub.take(), [{ type: PACKET.SUBACK, packetId: 1, codes: [0, 1, 0x80] }]);
  const pub = r.client({ clientId: 'pub' }); pub.take();
  pub.send(publishPacket({ topic: 'home/kitchen/temp', payload: Buffer.from('21.5'), qos: 1, retain: false, packetId: 42 }));
  assert.deepEqual(pub.take(), [{ type: PACKET.PUBACK, packetId: 42 }]);
  const [got] = sub.take();
  assert.deepEqual(text(got), { type: PACKET.PUBLISH, dup: false, qos: 1, retain: false, topic: 'home/kitchen/temp', packetId: got.packetId, payload: '21.5' });
  pub.send(publishPacket({ topic: 'office/temp', payload: Buffer.from('x'), qos: 0, retain: false }));
  assert.deepEqual(sub.take(), [], 'no matching subscription');
  sub.send(ackPacket(PACKET.PUBACK, got.packetId));
  const s = r.state();
  assert.deepEqual(s.delivered.map((d) => [d.clientId, d.topic, d.payload, d.qos, d.acked]), [['sub', 'home/kitchen/temp', '21.5', 1, true]]);
  assert.deepEqual(s.published.map((p) => [p.clientId, p.via, p.topic, p.qos]), [['pub', 'client', 'home/kitchen/temp', 1], ['pub', 'client', 'office/temp', 0]]);
  assert.deepEqual(s.topics['home/kitchen/temp'].count, 1);
  assert.deepEqual(s.subscriptions, [{ clientId: 'sub', filter: 'home/+/temp', qos: 0 }, { clientId: 'sub', filter: 'home/#', qos: 1 }]);
  sub.send(unsubscribePacket(2, ['home/#', 'never/subscribed']));
  assert.deepEqual(sub.take(), [{ type: PACKET.UNSUBACK, packetId: 2 }]);
  assert.deepEqual(r.state().subscriptions.map((x) => x.filter), ['home/+/temp']);
});

test('QoS 2 runs PUBREC/PUBREL/PUBCOMP in both directions without duplicate delivery (§4.3.3)', () => {
  const r = rig();
  const sub = r.client({ clientId: 'sub' }); sub.take();
  sub.send(subscribePacket(1, [{ filter: 'cmd', qos: 2 }])); sub.take();
  const pub = r.client({ clientId: 'pub' }); pub.take();
  const once = publishPacket({ topic: 'cmd', payload: Buffer.from('on'), qos: 2, retain: false, packetId: 5 });
  pub.send(once);
  assert.deepEqual(pub.take(), [{ type: PACKET.PUBREC, packetId: 5 }]);
  pub.send(publishPacket({ topic: 'cmd', payload: Buffer.from('on'), qos: 2, retain: false, packetId: 5, dup: true }));
  assert.deepEqual(pub.take(), [{ type: PACKET.PUBREC, packetId: 5 }], 'a resent PUBLISH before PUBREL is acknowledged again, not delivered again');
  pub.send(ackPacket(PACKET.PUBREL, 5));
  assert.deepEqual(pub.take(), [{ type: PACKET.PUBCOMP, packetId: 5 }]);
  const delivered = sub.take();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].qos, 2);
  sub.send(ackPacket(PACKET.PUBREC, delivered[0].packetId));
  assert.deepEqual(sub.take(), [{ type: PACKET.PUBREL, packetId: delivered[0].packetId }]);
  assert.equal(r.state().delivered[0].acked, false, 'not complete until PUBCOMP');
  sub.send(ackPacket(PACKET.PUBCOMP, delivered[0].packetId));
  assert.equal(r.state().delivered[0].acked, true);
  assert.equal(r.state().published.length, 1);
});

test('retained messages: configured, replaced, sent with RETAIN 1 on a new subscription, deleted by an empty payload (§3.3.1.3)', () => {
  const r = rig({ retained: { 'cfg/interval': '5', 'cfg/bin': { base64: 'AAE=', qos: 1 } } });
  const c = r.client({ clientId: 'a' }); c.take();
  c.send(subscribePacket(1, [{ filter: 'cfg/#', qos: 1 }]));
  const [ack, ...retained] = c.take();
  assert.equal(ack.type, PACKET.SUBACK);
  assert.deepEqual(retained.map((p) => [p.topic, p.payload.toString('base64'), p.qos, p.retain]), [['cfg/interval', 'NQ==', 0, true], ['cfg/bin', 'AAE=', 1, true]]);
  c.send(ackPacket(PACKET.PUBACK, retained[1].packetId));
  r.broker.publish({ topic: 'cfg/interval', payload: '10', retain: true });
  assert.deepEqual(c.take().map((p) => [p.payload.toString(), p.retain]), [['10', false]], 'an established subscription gets RETAIN 0');
  assert.equal(r.state().retained['cfg/interval'].payload, '10');
  r.broker.publish({ topic: 'cfg/interval', payload: '', retain: true });
  assert.equal(r.state().retained['cfg/interval'], undefined);
  assert.deepEqual(r.state().published.map((p) => [p.clientId, p.via]), [[null, 'action'], [null, 'action']]);
});

test('the will is published on an ungraceful close and discarded on DISCONNECT (§3.1.2.5, §3.14)', () => {
  const r = rig();
  const watch = r.client({ clientId: 'watch' }); watch.take();
  watch.send(subscribePacket(1, [{ filter: 'status/#', qos: 0 }])); watch.take();
  const will = { topic: 'status/esp', payload: 'offline', qos: 0, retain: true };
  r.client({ clientId: 'esp', will }).session.closed();
  assert.deepEqual(watch.take().map((p) => [p.topic, p.payload.toString()]), [['status/esp', 'offline']]);
  assert.equal(r.state().retained['status/esp'].payload, 'offline', 'Will Retain stores it');
  assert.deepEqual(r.state().published.at(-1).via, 'will');
  const polite = r.client({ clientId: 'esp2', will: { ...will, topic: 'status/esp2' } }); polite.take();
  polite.send(disconnect());
  assert.equal(polite.closed, true);
  assert.deepEqual(watch.take(), []);
  assert.deepEqual(r.state().clients.map((c) => [c.clientId, c.connected, c.disconnect]), [['watch', true, null], ['esp', false, 'network'], ['esp2', false, 'client']]);
});

test('keep alive: PINGREQ gets PINGRESP and resets the timer; silence for 1.5 x Keep Alive closes and publishes the will (§3.1.2.10)', () => {
  const r = rig();
  const watch = r.client({ clientId: 'watch' }); watch.take(); watch.send(subscribePacket(1, [{ filter: 'lwt', qos: 0 }])); watch.take();
  const c = r.client({ clientId: 'esp', keepAlive: 10, will: { topic: 'lwt', payload: 'gone', qos: 0, retain: false } }); c.take();
  r.advance(14_000_000); c.send(pingreq());
  assert.deepEqual(c.take(), [{ type: PACKET.PINGRESP }]);
  assert.equal(r.state().clients.find((x) => x.clientId === 'esp').pings, 1);
  r.advance(14_999_999);
  assert.equal(c.closed, false, 'the deadline moved with the PINGREQ');
  r.advance(1);
  assert.equal(c.closed, true);
  assert.equal(r.state().clients.find((x) => x.clientId === 'esp').disconnect, 'keepalive-timeout');
  assert.deepEqual(watch.take().map((p) => p.payload.toString()), ['gone']);
});

test('a persistent session keeps subscriptions, queues QoS 1 while offline and resends unacknowledged messages with DUP on resume (§3.1.2.4, §4.4)', () => {
  const r = rig();
  const first = r.client({ clientId: 'esp', cleanSession: false }); first.take();
  first.send(subscribePacket(1, [{ filter: 'cmd', qos: 1 }])); first.take();
  r.broker.publish({ topic: 'cmd', payload: 'a', qos: 1 });
  const [unacked] = first.take();
  first.session.closed();
  r.broker.publish({ topic: 'cmd', payload: 'b', qos: 1 });
  r.broker.publish({ topic: 'cmd', payload: 'c', qos: 0 });
  const again = r.client({ clientId: 'esp', cleanSession: false });
  const [connack, resent, queued, ...rest] = again.take();
  assert.deepEqual(connack, { type: PACKET.CONNACK, sessionPresent: true, returnCode: 0 });
  assert.deepEqual([resent.payload.toString(), resent.dup, resent.packetId], ['a', true, unacked.packetId]);
  assert.deepEqual([queued.payload.toString(), queued.dup], ['b', false]);
  assert.deepEqual(rest, [], 'QoS 0 is not stored for an offline session');
  const clean = r.client({ clientId: 'esp' });
  assert.deepEqual(clean.take(), [{ type: PACKET.CONNACK, sessionPresent: false, returnCode: 0 }]);
  assert.equal(again.closed, true, 'the same client identifier takes over the old connection (MQTT-3.1.4-2)');
  assert.deepEqual(r.state().subscriptions, [], 'clean session discards the stored subscriptions');
});

test('histories keep the most recent entries and count what they dropped', () => {
  const r = rig({ history: 2 });
  for (const n of [1, 2, 3]) r.broker.publish({ topic: 't', payload: String(n) });
  assert.deepEqual(r.state().published.map((p) => p.payload), ['2', '3']);
  assert.equal(r.state().dropped.published, 1);
  assert.deepEqual([r.state().topics.t.count, r.state().topics.t.last.payload], [3, '3'], 'per-topic counts are exact even when history is bounded');
});

/* ---------------- 虚拟局域网上的 broker ---------------- */
const STATION_MAC = Buffer.from([0x24, 0x0a, 0xc4, 0, 0, 1]);
const STATION_IP = ipBytes('192.168.4.2');

async function lan(ap = {}, stimuli = []) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ['wifi'], resolve: (n) => n, hw, buses: {} });
  port.powered = true;
  const out = []; let deliver = null;
  port.wifiLink = (config, onFrame) => { deliver = onFrame; return (f) => out.push(Buffer.from(f)); };
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap', ...ap }], stimuli }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  return { w, out, events, advance, deliver: (f) => deliver(f), state: () => w.report().n.state };
}

/* 固件这端的 TCP：SYN（带 MSS 与窗口）、按序发数据、确认收到的段，把 broker 发来的字节拼起来 */
function station(n, { dst = '192.168.4.1', port = 1883, window = 5760, mss = 1436 } = {}) {
  const dstIp = ipBytes(dst); let seq = 5000; let ack = 0; let seen = n.out.length; let wnd = window;
  const segment = (flags, data = Buffer.alloc(0), options = Buffer.alloc(0)) => {
    const payload = tcpPayload({ src: STATION_IP, dst: dstIp, srcPort: 50001, dstPort: port, seq, ack, flags, data });
    const withOptions = options.length ? Buffer.concat([payload.subarray(0, 20), options, payload.subarray(20)]) : payload;
    if (options.length) withOptions[12] = ((20 + options.length) / 4) << 4;
    withOptions.writeUInt16BE(wnd, 14);
    withOptions.writeUInt16BE(0, 16); // 不重算校验和：虚拟局域网不校验入站 TCP 校验和
    n.deliver(ipv4Frame({ dstMac: Buffer.alloc(6, 2), srcMac: STATION_MAC, src: STATION_IP, dst: dstIp, proto: PROTO.TCP, payload: withOptions }));
    seq += data.length + (flags & (F.SYN | F.FIN) ? 1 : 0);
  };
  const incoming = () => { const segs = n.out.slice(seen).map((f) => parseTcp(parseFrame(f).ip.payload)); seen = n.out.length; return segs; };
  const s = {
    received: Buffer.alloc(0), segments: [],
    connect() {
      const mssOpt = Buffer.from([2, 4, mss >> 8, mss & 0xff]);
      segment(F.SYN, Buffer.alloc(0), mssOpt);
      const [synAck] = incoming();
      assert.equal(synAck.flags, F.SYN | F.ACK);
      ack = synAck.seq + 1;
      segment(F.ACK);
      return s;
    },
    /* drop：像 lwIP 交不给应用时那样丢掉到达的数据段（不收、不确认） */
    read({ ackIt = true, drop = false } = {}) {
      for (const seg of incoming()) {
        s.segments.push(seg);
        if (drop && seg.data.length) continue;
        if (seg.data.length && seg.seq === ack) { ack += seg.data.length; s.received = Buffer.concat([s.received, seg.data]); }
        if (seg.flags & F.FIN) ack += 1;
        if (seg.flags & F.RST) s.reset = true;
        if (seg.flags & F.FIN) s.finSeen = true;
      }
      if (ackIt) segment(F.ACK);
      return s;
    },
    packets() { const got = []; for (let d = decodeServerPacket(s.received); d; d = decodeServerPacket(s.received)) { got.push(d.packet); s.received = s.received.subarray(d.length); } return got; },
    send(bytes) { segment(F.ACK | F.PSH, bytes); return s.read(); },
    fin() { segment(F.ACK | F.FIN); return s.read(); },
    window(v) { wnd = v; },
  };
  return s;
}

test('a declared broker answers MQTT on its port at any address over a real TCP stream; the connection outcome is mqtt', async () => {
  const n = await lan({ http: { '/': 'x' }, mqtt: true });
  const esp = station(n, { dst: '10.0.0.7' }).connect();
  esp.send(connectPacket({ clientId: 'esp-sensor-01', keepAlive: 15 }));
  assert.deepEqual(esp.packets(), [{ type: PACKET.CONNACK, sessionPresent: false, returnCode: 0 }]);
  esp.send(subscribePacket(1, [{ filter: 'esp/cmd', qos: 1 }]));
  assert.deepEqual(esp.packets(), [{ type: PACKET.SUBACK, packetId: 1, codes: [1] }]);
  esp.send(publishPacket({ topic: 'esp/telemetry', payload: Buffer.from('{"t":21}'), qos: 0, retain: false }));
  const s = n.state();
  assert.deepEqual(s.connections, [{ to: '10.0.0.7:1883', outcome: 'mqtt' }]);
  assert.deepEqual(s.mqtt.published.map((p) => [p.clientId, p.topic, p.payload]), [['esp-sensor-01', 'esp/telemetry', '{"t":21}']]);
  assert.deepEqual([s.mqtt.address, s.mqtt.port, s.mqtt.auth], [MQTT_DEFAULTS.address, 1883, 'anonymous']);
  assert.deepEqual(s.http, []);
  assert.ok(n.events.some((e) => e.kind === 'mqtt-publish' && e.data.topic === 'esp/telemetry'));
});

test('mqtt-publish stimuli reach the subscribed firmware; the broker respects the station window and MSS', async () => {
  const big = 'x'.repeat(3000);
  const n = await lan({ mqtt: { port: 1884 } }, [{ at: '1s', device: 'n', action: 'mqtt-publish', topic: 'esp/cmd', payload: big, qos: 1 }]);
  const esp = station(n, { port: 1884, window: 1200, mss: 536 }).connect();
  esp.send(connectPacket({ clientId: 'esp' })); esp.packets();
  esp.send(subscribePacket(1, [{ filter: 'esp/#', qos: 1 }])); esp.packets();
  n.advance(1_000_000);
  esp.read({ ackIt: false });
  const inFlight = esp.segments.filter((g) => g.data.length).slice(-3);
  assert.ok(inFlight.every((g) => g.data.length <= 536), 'segments never exceed the station MSS');
  assert.ok(inFlight.reduce((sum, g) => sum + g.data.length, 0) <= 1200, 'unacknowledged bytes never exceed the station window');
  for (let i = 0; i < 10 && esp.packets().length === 0; i++) esp.read();
  const s = n.state().mqtt;
  assert.equal(s.delivered[0].bytes, 3000);
  assert.equal(s.published[0].via, 'action');
});

test('broker names resolve to the broker address; circuit DNS wins; undeclared broker keeps today\'s unanswered and refused outcomes', async () => {
  const n = await lan({ mqtt: { hosts: ['broker.lan', '*.mqtt.lan'] }, dns: { 'broker.lan': '10.9.9.9' } });
  const ask = (name) => {
    const labels = name.split('.').flatMap((l) => [l.length, ...Buffer.from(l)]);
    const q = Buffer.from([0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, 1, 0, 1]);
    n.deliver(ipv4Frame({ dstMac: Buffer.alloc(6, 2), srcMac: STATION_MAC, src: STATION_IP, dst: ipBytes('192.168.4.1'), proto: PROTO.UDP, payload: udpPayload({ src: STATION_IP, dst: ipBytes('192.168.4.1'), srcPort: 3000, dstPort: 53, data: q }) }));
    return [...parseUdp(parseFrame(n.out.at(-1)).ip.payload).data.subarray(-4)].join('.');
  };
  assert.equal(ask('a.mqtt.lan'), MQTT_DEFAULTS.address);
  assert.equal(ask('broker.lan'), '10.9.9.9');
  const none = await lan({ http: { '/': 'x' } });
  const esp = station(none).connect();
  esp.send(connectPacket({ clientId: 'esp' }));
  assert.equal(esp.reset, true);
  assert.deepEqual(none.state().connections.map((c) => [c.outcome, c.protocol]), [['unanswered', 'mqtt']]);
  assert.equal(none.state().mqtt, null);
});

test('TLS to the broker port or to 8883 is recorded with its SNI and reset, never answered', async () => {
  const hello = (sni) => {
    const name = Buffer.from(sni);
    const ext = Buffer.concat([Buffer.from([0, 0]), Buffer.from([0, name.length + 5, 0, name.length + 3, 0, 0, name.length]), name]);
    const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0, 0, 2, 0x13, 0x01, 1, 0]), Buffer.from([0, ext.length]), ext]);
    const hs = Buffer.concat([Buffer.from([1, 0, body.length >> 8, body.length & 0xff]), body]);
    return Buffer.concat([Buffer.from([0x16, 3, 1, hs.length >> 8, hs.length & 0xff]), hs]);
  };
  for (const port of [1883, 8883]) {
    const n = await lan({ mqtt: true });
    const esp = station(n, { port }).connect();
    esp.send(hello('broker.emqx.io'));
    assert.equal(esp.reset, true, String(port));
    assert.deepEqual(n.state().tls.map((t) => [t.to, t.sni, t.answered]), [[`192.168.4.1:${port}`, 'broker.emqx.io', false]]);
    assert.deepEqual(n.state().connections.map((c) => c.outcome), ['tls-refused']);
    assert.deepEqual(n.state().mqtt.connects, []);
  }
});

/* HTTP 应答与 broker 走同一条发送路径：比对方窗口大得多的正文按 MSS 分段、在途字节不超过窗口，窗口为 0 时停下等窗口更新 */
test('an HTTP body larger than the station window is sent within its window and MSS and arrives intact', async () => {
  const body = Array.from({ length: 3000 }, (_, i) => `${String(i).padStart(9, '0')}\n`).join(''); // 30000 字节，每行带序号，错位或丢段都看得出
  const window = 5760; const mss = 1436; // arduino-esp32 lwIP 的缺省接收窗口与 MSS
  const n = await lan({ http: { '/big': body } });
  const esp = station(n, { port: 80, window, mss }).connect();
  esp.send(Buffer.from('GET /big HTTP/1.1\r\nHost: x\r\n\r\n'));
  /* 不读的应用：窗口收到 0，虚拟主机必须停下 */
  esp.window(0); esp.read();
  const stalled = esp.segments.length;
  esp.read({ ackIt: false });
  assert.equal(esp.segments.length, stalled, 'nothing is sent into a zero window');
  esp.window(window);
  for (let round = 0; round < 100 && !esp.finSeen; round++) {
    esp.read();
    const before = esp.segments.length;
    esp.read({ ackIt: false });
    const burst = esp.segments.slice(before).filter((g) => g.data.length);
    assert.ok(burst.every((g) => g.data.length <= mss), `segments ${burst.map((g) => g.data.length)} exceed MSS ${mss}`);
    assert.ok(burst.reduce((sum, g) => sum + g.data.length, 0) <= window, 'unacknowledged bytes never exceed the advertised window');
  }
  assert.equal(esp.finSeen, true, 'the response ends with FIN after the whole body');
  const text = esp.received.toString('latin1');
  assert.match(text, /^HTTP\/1\.1 200 OK\r\nContent-Length: 30000\r\n/);
  assert.equal(text.slice(text.indexOf('\r\n\r\n') + 4), body);
  assert.ok(esp.segments.some((g) => g.data.length === mss), 'full-size segments are used');
  assert.deepEqual(n.state().connections.map((c) => c.outcome), ['http']);
});

test('HTTP dispatch waits for a complete body, handles 100 Continue, and records an opted-in POST payload', async () => {
  const n = await lan({ http: { '/api': 'legacy', 'POST /api': { status: 201, headers: { 'Content-Type': 'application/json' }, body: '{}', captureBody: true } } });
  const esp = station(n, { port: 80 }).connect();
  esp.send(Buffer.from('PO'));
  esp.send(Buffer.from('ST /api HTTP/1.1\r\nHost: x\r\nContent-Length: 6\r\nExpect: 100-continue\r\n\r\n'));
  assert.equal(esp.received.toString(), 'HTTP/1.1 100 Continue\r\n\r\n');
  esp.send(Buffer.from('ab'));
  assert.deepEqual(n.state().http, []);
  esp.send(Buffer.from('你')).send(Buffer.from('c'));
  assert.match(esp.received.toString(), /HTTP\/1\.1 201 Created\r\nContent-Type: application\/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n\{\}$/);
  assert.deepEqual(n.state().http, [{ host: '192.168.4.1', method: 'POST', path: '/api', status: 201, body: 'ab你c', bodyBytes: 6, truncated: false }]);
});

test('HTTP recognizes chunked trailers, sends no HEAD body, and rejects conflicting body framing', async () => {
  const http = { 'POST /api': { captureBody: true }, 'GET /api': { body: 'hello' } };
  const n = await lan({ http });
  const esp = station(n, { port: 80 }).connect();
  esp.send(Buffer.from('POST /api HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ntes'));
  esp.send(Buffer.from('t\r\n0\r\nX-Result: ok\r\n'));
  assert.equal(esp.received.length, 0);
  esp.send(Buffer.from('\r\n'));
  assert.equal(n.state().http[0].body, 'test');
  const head = station(await lan({ http }), { port: 80 }).connect();
  head.send(Buffer.from('HEAD /api HTTP/1.1\r\nHost: x\r\n\r\n'));
  assert.equal(head.received.toString(), 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n');
  const rejected = await lan({ http });
  const conflict = station(rejected, { port: 80 }).connect();
  conflict.send(Buffer.from('POST /api HTTP/1.1\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n'));
  assert.equal(rejected.state().http[0].status, 400);
  assert.equal(Object.hasOwn(rejected.state().http[0], 'body'), false);
  await assert.rejects(lan({ http: { '/api': { headers: { 'Content-Length': '10' } } } }), /managed by the virtual host/);
});

/* 固件的 TCP 栈会丢窗口内的段（lwIP 在上一段还交不给应用时丢新段、不确认）：虚拟主机按 RFC 6298 在 1 s 后从最早未确认的字节重发，
   再丢就加倍等待；全部确认之后不再有重传 */
test('segments the station drops are retransmitted from the first unacknowledged byte after the RTO, with backoff, and the body arrives intact', async () => {
  const body = Array.from({ length: 3000 }, (_, i) => `${String(i).padStart(9, '0')}\n`).join('');
  const n = await lan({ http: { '/big': body } });
  const esp = station(n, { port: 80, window: 5760, mss: 1436 }).connect();
  /* send 已把第一窗收下并确认，主机接着发出的第二窗在路上 */
  esp.send(Buffer.from('GET /big HTTP/1.1\r\nHost: x\r\n\r\n'));
  const before = esp.segments.length;
  esp.read({ drop: true });                     // 这一窗全丢：只重复确认原来的位置
  const dropped = esp.segments.slice(before).filter((g) => g.data.length);
  assert.ok(dropped.length > 0);
  const quiet = esp.segments.length;
  n.advance(999_000); esp.read({ ackIt: false });
  assert.equal(esp.segments.length, quiet, 'nothing is retransmitted before the 1 s RTO');
  n.advance(1_000); esp.read({ ackIt: false, drop: true });
  const retx = esp.segments.slice(quiet).filter((g) => g.data.length);
  assert.ok(retx.length >= 1 && retx[0].seq === dropped[0].seq, `retransmission starts at the first unacknowledged byte ${dropped[0].seq}`);
  const again = esp.segments.length;
  n.advance(1_999_000); esp.read({ ackIt: false });
  assert.equal(esp.segments.length, again, 'the second RTO is doubled to 2 s');
  n.advance(1_000);
  for (let round = 0; round < 200 && !esp.finSeen; round++) { esp.read(); n.advance(1_000); }
  assert.equal(esp.finSeen, true);
  const text = esp.received.toString('latin1');
  assert.equal(text.slice(text.indexOf('\r\n\r\n') + 4), body);
  const settled = esp.segments.length;
  n.advance(120_000_000); esp.read({ ackIt: false });
  assert.equal(esp.segments.length, settled, 'once everything is acknowledged no timer retransmits');
});

test('a station FIN without DISCONNECT is a network close: the will goes out and the broker closes its side', async () => {
  const n = await lan({ mqtt: true });
  const esp = station(n).connect();
  esp.send(connectPacket({ clientId: 'esp', will: { topic: 'lwt', payload: 'bye', qos: 0, retain: true } })); esp.packets();
  esp.fin();
  assert.equal(esp.finSeen, true, 'the broker closes its side');
  const s = n.state().mqtt;
  assert.deepEqual([s.clients[0].connected, s.clients[0].disconnect, s.retained.lwt.payload], [false, 'network', 'bye']);
});

test('a scheduled MQTT reset fires the will, preserves a durable session and delivers queued QoS 1 after reconnect', async () => {
  const n = await lan({ mqtt: true });
  const connect = connectPacket({ clientId: 'durable', cleanSession: false, will: { topic: 'status', payload: Buffer.from('lost'), qos: 1, retain: true } });
  const esp = station(n).connect();
  esp.send(connect);
  assert.equal(esp.packets()[0].sessionPresent, false);
  esp.send(subscribePacket(8, [{ filter: 'command', qos: 1 }]));
  esp.packets();
  n.w.send({ device: 'n', action: 'mqtt-disconnect', clientId: 'other' }); n.w.pump();
  assert.equal(n.state().mqtt.clients[0].connected, true);
  n.w.send({ device: 'n', action: 'mqtt-disconnect', clientId: 'durable' }); n.w.pump();
  esp.read({ ackIt: false });
  assert.equal(esp.reset, true);
  assert.equal(n.state().mqtt.clients[0].disconnect, 'scenario');
  assert.equal(n.state().mqtt.retained.status.payload, 'lost');
  assert.deepEqual(n.events.filter((e) => e.kind === 'mqtt-disconnect-action').map((e) => e.data.disconnected), [0, 1]);
  n.w.send({ device: 'n', action: 'mqtt-publish', topic: 'command', payload: 'resume', qos: 1 }); n.w.pump();
  const next = station(n).connect();
  next.send(connect);
  const [ack, replay] = next.packets();
  assert.equal(ack.sessionPresent, true);
  assert.equal(replay.payload.toString(), 'resume');
  next.send(ackPacket(PACKET.PUBACK, replay.packetId));
  assert.equal(n.state().mqtt.delivered[0].acked, true);
});

test('wifi-ap mqtt parameters and mqtt-publish actions are validated before the firmware starts', async () => {
  for (const mqtt of [{ port: 0 }, { users: { a: 1 } }, { retained: { 'a/+': 'x' } }, { retained: { a: '' } }, { history: 0 }, { tls: true }, 'yes']) {
    await assert.rejects(loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap', mqtt }] }), { code: 'SIM_CIRCUIT_INVALID' }, JSON.stringify(mqtt));
  }
  const pub = (args, mqtt = true) => loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap', mqtt }], stimuli: [{ at: 0, device: 'n', action: 'mqtt-publish', ...args }] });
  await assert.rejects(pub({ topic: 'a' }, false), /declares no MQTT broker/);
  for (const args of [{}, { topic: 'a/#' }, { topic: 'a', qos: 3 }, { topic: 'a', payload: 1 }, { topic: 'a', payload: 'x', base64: 'eA==' }, { topic: 'a', retain: 'yes' }, { topic: 'a', extra: 1 }]) {
    await assert.rejects(pub(args), { code: 'SIM_CIRCUIT_INVALID' }, JSON.stringify(args));
  }
  assert.equal((await pub({ topic: 'a/b', payload: 'on', qos: 2, retain: true })).stimuli[0].action, 'mqtt-publish');
});

/* 没人发布过的主题与保留消息（wifi-ap 观测声明的 absent）：点值、时间窗与探针同一口径——计数 0，最后一条与保留消息 null */
test('a topic nobody published reads count 0 and null last/retained in point checks, ever/always windows and probes; a topic published mid-window changes at that instant', async () => {
  const topic = (t, rest) => `mqtt.topics.${t}.${rest}`;
  const expect = [
    { device: 'n', path: topic('lab/none', 'count'), from: 0, to: '3s', mode: 'always', equals: 0 },
    { device: 'n', path: topic('lab/none', 'last'), from: 0, to: '3s', mode: 'always', equals: null },
    { device: 'n', path: topic('lab/none', 'last.payload'), from: 0, to: '3s', mode: 'ever', equals: null },
    { device: 'n', path: 'mqtt.retained.lab/none.payload', from: 0, to: '3s', mode: 'always', equals: null },
    { device: 'n', path: topic('lab/none', 'count'), at: '3s', equals: 0 },
    { device: 'n', path: topic('lab/once', 'count'), from: 0, to: '3s', mode: 'ever', equals: 1 },
    { device: 'n', path: topic('lab/once', 'count'), from: 0, to: '3s', mode: 'always', equals: 0 },
    { device: 'n', path: topic('lab/once', 'count'), from: 0, to: '1s', mode: 'always', equals: 0 },
    { device: 'n', path: topic('lab/once', 'last.payload'), from: 0, to: '1s', mode: 'always', equals: null },
    { device: 'n', path: topic('lab/once', 'last.payload'), at: '2s', equals: 'hi' },
    { device: 'n', path: 'mqtt.retained.lab/once.payload', at: '500ms', equals: null },
    { device: 'n', path: 'mqtt.retained.lab/once.payload', from: 0, to: '3s', mode: 'ever', equals: 'hi' },
  ];
  const probes = [{ device: 'n', path: topic('lab/none', 'count'), at: '2s' }, { device: 'n', path: 'mqtt.retained.lab/none', at: '2s' }];
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ['wifi'], resolve: (x) => x, hw, buses: {} });
  port.powered = true;
  port.wifiLink = () => () => {};
  const w = createWorld({ circuit: await loadCircuit({
    devices: [{ id: 'n', type: 'wifi-ap', mqtt: true }],
    stimuli: [{ at: '1s', device: 'n', action: 'mqtt-publish', topic: 'lab/once', payload: 'hi', retain: true }],
    expect, probes,
  }), port });
  const end = 3_000_000;
  while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); }
  t = end; port.fireDue();
  const checks = w.checks();
  assert.deepEqual(checks.map((c) => c.ok), [true, true, true, true, true, true, false, true, true, true, true, true], JSON.stringify(checks));
  assert.deepEqual(checks.map((c) => c.actual), [0, null, null, null, 0, 1, 1, 0, null, 'hi', null, 'hi']);
  assert.equal(checks[5].firstAt, 1_000_000, 'the count becomes 1 at the publish instant');
  assert.equal(checks[6].firstAt, 1_000_000);
  assert.deepEqual(w.probes().map((p) => p.values.map((v) => v.value)), [[0], [null]]);
  /* 状态本身不改：表里仍只有收到过消息的主题 */
  assert.deepEqual(Object.keys(w.report().n.state.mqtt.topics), ['lab/once']);
});

test('without a declared broker mqtt is null and topic paths stay unobservable, not 0', async () => {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ['wifi'], resolve: (x) => x, hw, buses: {} });
  port.powered = true; port.wifiLink = () => () => {};
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'n', type: 'wifi-ap' }], expect: [{ device: 'n', path: 'mqtt.topics.lab/none.count', at: '1s', equals: 0 }] }), port });
  while (port.nextDueUs() <= 1_000_000) { t = port.nextDueUs(); port.fireDue(); }
  assert.deepEqual(w.checks().map((c) => [c.ok, c.actual]), [[false, undefined]]);
});
