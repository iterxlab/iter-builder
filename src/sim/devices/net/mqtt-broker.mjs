/**
 * [INPUT]: 依赖 ./mqtt-codec 的报文编解码与主题规则；时钟与定时器由调用方给（nowUs、after），传输由调用方给（每条连接一个 {write(bytes), close(), reset()}）。
 * [OUTPUT]: 对外提供 createBroker({config, nowUs, after, emit, mark}) → {accept(link) → {data(bytes), closed()}, publish(args), disconnect(args), dropAll(), state()}、
 *           MQTT_DEFAULTS（端口、地址、域名、历史上限）、mqttParam（wifi-ap 的 mqtt 参数规格）与 mqttProblem（逐字段校验）、mqttPublishProblem（mqtt-publish 动作参数校验）、payloadView。
 * [POS]: sim/devices/net 的虚拟 MQTT broker（MQTT 3.1.1，兼容 3.1）：与传输无关的会话状态机，wifi-ap 把 broker 端口上的 TCP 字节流交给它。
 *        实现 OASIS MQTT 3.1.1 的服务器义务：CONNECT/CONNACK（认证、clean session、会话恢复、客户端标识）、保活（1.5 倍超时）、SUBSCRIBE/UNSUBSCRIBE（+ / # 通配符）、
 *        PUBLISH QoS 0/1/2（两个方向的确认流程）、保留消息、遗嘱、DISCONNECT；违反规范的报文按 §4.8 关闭网络连接并记下原因。MQTT 5.0 回 CONNACK 0x01（§3.1.2.2）后断开，不伪装支持。
 *        只做明文 TCP 上的 MQTT：TLS（8883）与 WebSocket 不在这里（wifi-ap 照旧如实拒绝 / 无人应答）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { isUtf8 } from 'node:buffer';
import { ackPacket, connack, CONNACK, decodePacket, PACKET, packetName, pingresp, publishPacket, suback, SUBACK_FAILURE, topicFilterProblem, topicMatches, topicNameProblem, unsuback } from './mqtt-codec.mjs';

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/* 地址取 RFC 5737 文档网段 TEST-NET-3（与 NTP 的 203.0.113.123 同段、不会撞上热点网段或电路声明的主机）；
 * hosts 是固件里常写的公共测试 broker 域名：声明了 broker 才解析，电路 dns 里同名的声明优先。history 是 published / delivered / connects 各自保留的最近条数，payloadLimit 是每条记录保存的负载字节数 */
/* 离线持久会话的排队上限（§3.1.2.4 允许服务器设限）：超出的消息丢弃并计入 dropped.queued */
const QUEUE_LIMIT = 1000;
export const MQTT_DEFAULTS = Object.freeze({
  port: 1883,
  address: '203.0.113.83',
  hosts: Object.freeze(['broker.emqx.io', 'broker-cn.emqx.io', 'test.mosquitto.org', 'broker.hivemq.com', 'mqtt.eclipseprojects.io', 'broker.mqttdashboard.com', 'public.mqtthq.com', 'mqtt.flespi.io']),
  history: 500,
  payloadLimit: 4096,
});
const PARAM_KEYS = ['port', 'address', 'hosts', 'users', 'retained', 'history', 'payloadLimit'];
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isQos = (q) => q === 0 || q === 1 || q === 2;

/* 保留消息的初值：字符串（UTF-8 负载）或 {payload? | base64?, qos?} */
function retainedProblem(topic, v) {
  const p = topicNameProblem(topic);
  if (p) return `retained ${JSON.stringify(topic)}: ${p}`;
  /* §3.3.1.3：零长度负载的保留消息就是“删除保留消息”，不能作为保留初值 */
  const empty = `retained ${JSON.stringify(topic)} has an empty payload (a zero-length retained message deletes, it is never stored)`;
  if (typeof v === 'string') return v === '' ? empty : null;
  if (!isPlainObject(v) || Object.keys(v).some((k) => !['payload', 'base64', 'qos'].includes(k))) return `retained ${JSON.stringify(topic)} must be a string or {payload | base64, qos?}`;
  if ((v.payload !== undefined) === (v.base64 !== undefined)) return `retained ${JSON.stringify(topic)} needs exactly one of payload (UTF-8 string) or base64`;
  if (v.payload !== undefined && typeof v.payload !== 'string') return `retained ${JSON.stringify(topic)}.payload must be a string`;
  if (v.base64 !== undefined && !(typeof v.base64 === 'string' && Buffer.from(v.base64, 'base64').toString('base64') === v.base64)) return `retained ${JSON.stringify(topic)}.base64 is not canonical base64`;
  if (v.qos !== undefined && !isQos(v.qos)) return `retained ${JSON.stringify(topic)}.qos must be 0, 1 or 2`;
  if ((v.payload ?? v.base64) === '') return empty;
  return null;
}

/** mqtt 参数逐字段的问题描述或 null（wifi-ap 的 checkParams 调用，坏参数在固件启动前带具体原因失败）。 */
export function mqttProblem(v) {
  if (!isPlainObject(v)) return 'must be an object';
  const unknown = Object.keys(v).filter((k) => !PARAM_KEYS.includes(k));
  if (unknown.length) return `unknown key(s) ${unknown.join(', ')}`;
  if (!(Number.isInteger(v.port) && v.port >= 1 && v.port <= 65535)) return 'port must be 1..65535';
  if (!IPV4.test(v.address)) return 'address must be an IPv4 address';
  if (!(Array.isArray(v.hosts) && v.hosts.every((h) => typeof h === 'string' && h.length > 0))) return 'hosts must be an array of names ("name" or "*.suffix")';
  if (v.users !== null && !(isPlainObject(v.users) && Object.values(v.users).every((p) => typeof p === 'string'))) return 'users must be {username: password} (strings)';
  if (!isPlainObject(v.retained)) return 'retained must be {topic: payload}';
  for (const [topic, value] of Object.entries(v.retained)) { const p = retainedProblem(topic, value); if (p) return p; }
  if (!(Number.isInteger(v.history) && v.history >= 1)) return 'history must be an integer >= 1';
  if (!(Number.isInteger(v.payloadLimit) && v.payloadLimit >= 0)) return 'payloadLimit must be an integer >= 0';
  return null;
}

/* wifi-ap 的 mqtt 参数：缺省 false（没有 broker，连接照旧是“没有模型的对端”）；true 或对象 = 声明一台 broker，对象与缺省合并。
 * users 缺省 null = 允许匿名与任意凭据；给了 {用户: 口令} 就必须带对得上的用户名与口令 */
export const mqttParam = {
  default: false,
  required: false,
  parse: (raw) => {
    if (raw === false) return false;
    const given = raw === true ? {} : raw;
    if (!isPlainObject(given)) return { invalid: true };
    return { ...MQTT_DEFAULTS, hosts: [...MQTT_DEFAULTS.hosts], users: null, retained: {}, ...given };
  },
  /* 形状在这里判；逐字段的问题由 wifi-ap 的 checkParams（mqttProblem）带着具体说明报出 */
  check: (v) => v === false || !v.invalid,
  hint: 'false, true, or {port?: 1883, address?: IPv4, hosts?: ["name", "*.suffix"], users?: {user: password}, retained?: {topic: "payload" | {payload | base64, qos?}}, history?: 500, payloadLimit?: 4096}',
};

/** mqtt-publish 动作的参数（场景里的一个外部客户端向 broker 发布）：坏参数在固件启动前失败。 */
export function mqttPublishProblem(a, params) {
  if (!params.mqtt) return 'this wifi-ap declares no MQTT broker (set its "mqtt" parameter)';
  const unknown = Object.keys(a).filter((k) => !['at', 'device', 'action', 'topic', 'payload', 'base64', 'qos', 'retain'].includes(k));
  if (unknown.length) return `unknown key(s) ${unknown.join(', ')}`;
  const p = topicNameProblem(a.topic);
  if (p) return `topic ${JSON.stringify(a.topic)}: ${p}`;
  if (a.payload !== undefined && a.base64 !== undefined) return 'give payload (UTF-8 string) or base64, not both';
  if (a.payload !== undefined && typeof a.payload !== 'string') return 'payload must be a string (sent as UTF-8); use base64 for binary payloads';
  if (a.base64 !== undefined && !(typeof a.base64 === 'string' && Buffer.from(a.base64, 'base64').toString('base64') === a.base64)) return 'base64 is not canonical base64';
  if (a.qos !== undefined && !isQos(a.qos)) return 'qos must be 0, 1 or 2';
  if (a.retain !== undefined && typeof a.retain !== 'boolean') return 'retain must be a boolean';
  return null;
}

export function mqttDisconnectProblem(a, params) {
  if (!params.mqtt) return 'this wifi-ap declares no MQTT broker (set its "mqtt" parameter)';
  const unknown = Object.keys(a).filter((key) => !['at', 'device', 'action', 'clientId'].includes(key));
  if (unknown.length) return `unknown key(s) ${unknown.join(', ')}`;
  if (a.clientId !== undefined && !(typeof a.clientId === 'string' && a.clientId.length > 0)) return 'clientId must be a non-empty string';
  return null;
}
mqttDisconnectProblem.argumentSchema = { type: 'object', required: [], properties: { clientId: { type: 'string', minLength: 1 } } };

const payloadOf = (v) => (typeof v === 'string' ? Buffer.from(v, 'utf8') : v.base64 !== undefined ? Buffer.from(v.base64, 'base64') : Buffer.from(v.payload ?? '', 'utf8'));

/* 负载进结果：整段是合法 UTF-8 时给 payload 文本（不含被截掉的部分，截断点退到字符边界），否则 payload null + base64；bytes 是未截短的长度 */
export function payloadView(bytes, limit) {
  const text = isUtf8(bytes);
  let end = Math.min(limit, bytes.length);
  if (text) while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  const kept = bytes.subarray(0, end);
  return { payload: text ? kept.toString('utf8') : null, ...(text ? {} : { base64: kept.toString('base64') }), bytes: bytes.length, truncated: end < bytes.length };
}

/* 有上限的历史：O(1) 环形缓冲保留最近 limit 条，丢掉的条数计入 dropped */
function history(limit) {
  const buf = new Array(limit);
  let head = 0; let count = 0; let dropped = 0;
  return {
    push(x) {
      if (count < limit) { buf[(head + count) % limit] = x; count++; }
      else { buf[head] = x; head = (head + 1) % limit; dropped++; }
      return x;
    },
    get items() {
      if (count === 0) return [];
      if (head === 0) return buf.slice(0, count);
      const out = new Array(count);
      const first = limit - head;
      for (let i = 0; i < first; i++) out[i] = buf[head + i];
      for (let i = 0; i < count - first; i++) out[first + i] = buf[i];
      return out;
    },
    get dropped() { return dropped; },
  };
}

/* 读取挂起切片里的 MQTT 固定头剩余长度：返回完整报文总字节数，0 表示头未收齐，-1 表示剩余长度超 4 字节（交给 decodePacket 报违规） */
function peekPacketNeed(chunks, totalLen) {
  if (totalLen < 2) return 0;
  let rem = 0; let mult = 1;
  let ci = 0; let off = 1;
  while (ci < chunks.length && off >= chunks[ci].length) { off -= chunks[ci].length; ci++; }
  for (let i = 1; i <= 4; i++) {
    if (i >= totalLen) return 0;
    while (off >= chunks[ci].length) { off -= chunks[ci].length; ci++; }
    const b = chunks[ci][off++];
    rem += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return i + 1 + rem;
    mult *= 128;
  }
  return -1;
}

export function createBroker({ config, nowUs, after, emit, mark }) {
  const us = () => Math.round(nowUs());
  const limit = config.payloadLimit;
  /* 会话（§3.1.2.4）按客户端标识存：订阅、未完成的 QoS 1/2 出站消息、等 PUBREL 的入站 QoS 2 标识、离线时排队的 QoS 1/2 消息 */
  const sessions = new Map();
  /* 结果里的客户端：每个出现过的标识一条，会话被清掉后仍保留它的最后状态 */
  const clients = new Map();
  const retained = new Map(Object.entries(config.retained).map(([topic, v]) => {
    const payload = payloadOf(v);
    return [topic, { payload, view: payloadView(payload, limit), qos: typeof v === 'string' ? 0 : v.qos ?? 0, at: 0, clientId: null }];
  }));
  const published = history(config.history); const delivered = history(config.history); const connects = history(config.history); const violations = history(config.history);
  const topics = new Map();
  let queueDropped = 0; let assigned = 0;

  const changed = (kind, data) => { emit(kind, data); mark(); };
  const record = (h, kind, entry) => { h.push(entry); changed(kind, { ...entry }); return entry; };

  const clientRecord = (id) => {
    if (!clients.has(id)) clients.set(id, { clientId: id, connected: false, user: null, protocol: null, cleanSession: null, keepAlive: null, connects: 0, pings: 0, will: null, disconnect: null });
    return clients.get(id);
  };

  /* ---------------- 出站 ---------------- */
  const nextPacketId = (s) => {
    for (let i = 0; i < 65535; i++) {
      s.nextPid = (s.nextPid % 65535) + 1;
      if (!s.inflight.has(s.nextPid)) return s.nextPid;
    }
    return null;
  };

  /* 交给一个在线会话：QoS > 0 时分配报文标识符并进在途表，等 PUBACK / PUBREC（§4.3.2–4.3.3） */
  const transmit = (s, msg, qos, retain, view = null, packetBytes = null) => {
    const packetId = qos > 0 ? nextPacketId(s) : null;
    /* 65535 个标识都在途（客户端一直不确认）：排进会话队列，等确认腾出标识再发 */
    if (qos > 0 && packetId === null) { queueOffline(s, msg, qos, retain); return; }
    const pv = view ?? payloadView(msg.payload, limit);
    const entry = record(delivered, 'mqtt-deliver', {
      at: us(), clientId: s.clientId, topic: msg.topic, ...pv, qos, retain, ...(qos > 0 ? { packetId, acked: false } : {}),
    });
    if (qos > 0) s.inflight.set(packetId, { msg, qos, retain, stage: 'publish', entry });
    s.conn.link.write(packetBytes ?? publishPacket({ topic: msg.topic, payload: msg.payload, qos, retain, packetId }));
  };

  /* 离线的持久会话（clean session 0）：QoS 1/2 消息排队，重连后发出（§3.1.2.4）；QoS 0 不存（规范允许不存）。排队有上限，超出的丢弃并计数 */
  const queueOffline = (s, msg, qos, retain = false) => {
    if (s.queue.length >= QUEUE_LIMIT) { queueDropped++; return; }
    s.queue.push({ msg, qos, retain });
  };

  /* §3.3.5：消息交给每个有匹配订阅的会话一次，QoS 取所有匹配订阅授予 QoS 的最大值与消息 QoS 的较小者；转发给已有订阅时 RETAIN 置 0（MQTT-3.3.1-9） */
  const route = (msg, view) => {
    let qos0Bytes = null;
    const topic = msg.topic;
    for (const s of sessions.values()) {
      let granted = s.subscriptions.get(topic);
      if (granted === undefined) granted = -1;
      if (s.wildSubs > 0 && granted < 2) {
        for (const [filter, qos] of s.subscriptions) if (qos > granted && topicMatches(filter, topic)) granted = qos;
      }
      if (granted < 0) continue;
      const qos = Math.min(granted, msg.qos);
      if (s.conn) {
        if (qos === 0) {
          qos0Bytes ??= publishPacket({ topic, payload: msg.payload, qos: 0, retain: false, packetId: null });
          transmit(s, msg, 0, false, view, qos0Bytes);
        } else {
          transmit(s, msg, qos, false, view);
        }
      } else if (qos > 0) queueOffline(s, msg, qos);
    }
  };

  /* broker 收到一条应用消息（客户端 PUBLISH、遗嘱、场景的 mqtt-publish）：记录、按 RETAIN 更新保留表（§3.3.1.3）、分发 */
  const ingest = (msg, clientId, via) => {
    const view = payloadView(msg.payload, limit);
    const entry = { at: us(), clientId, via, topic: msg.topic, ...view, qos: msg.qos, retain: msg.retain };
    published.push(entry);
    const t = topics.get(msg.topic) ?? { count: 0, last: null };
    t.count++; t.last = entry; topics.set(msg.topic, t);
    if (msg.retain) {
      /* 零长度负载：删除这个主题的保留消息，且不作为保留消息存下（MQTT-3.3.1-10、-11） */
      if (msg.payload.length === 0) retained.delete(msg.topic);
      else retained.set(msg.topic, { payload: msg.payload, view, qos: msg.qos, at: entry.at, clientId });
    }
    /* 事件在主题表与保留表更新之后发：世界在事件时刻补采时间窗，读到的必须是这条消息已经生效的状态（否则 ever 的 firstAt 晚一个采样格） */
    changed('mqtt-publish', { ...entry });
    route(msg, view);
  };

  /* ---------------- 连接的关闭 ---------------- */
  /* graceful：客户端发了 DISCONNECT（遗嘱丢弃，MQTT-3.14.4-3）；其余（网络断开、保活超时、协议违规、被同标识接管、局域网撤下）都发布遗嘱（§3.1.2.5） */
  const close = (conn, reason, { graceful = false, closeLink = true, detail, publishWill = ingest } = {}) => {
    if (conn.closed) return;
    conn.closed = true;
    if (closeLink) conn.link.close();
    const s = conn.session;
    if (!s || s.conn !== conn) return;
    s.conn = null;
    const c = clientRecord(s.clientId);
    c.connected = false; c.disconnect = reason;
    changed('mqtt-disconnect', { clientId: s.clientId, reason, ...(detail ? { detail } : {}) });
    const will = conn.will; conn.will = null;
    /* clean session 1 的会话随网络连接结束（MQTT-3.1.2-6） */
    if (s.cleanSession) sessions.delete(s.clientId);
    if (will && !graceful) publishWill({ topic: will.topic, payload: will.payload, qos: will.qos, retain: will.retain }, s.clientId, 'will');
  };

  const dropConnections = (connections, reason) => {
    const wills = [];
    const publishWill = (...args) => wills.push(args);
    for (const conn of connections) close(conn, reason, { closeLink: false, publishWill });
    for (const args of wills) ingest(...args);
  };

  const violate = (conn, v) => {
    record(violations, 'mqtt-violation', { at: us(), clientId: conn.session?.clientId ?? null, reason: v.violation, section: v.section });
    close(conn, 'protocol-error', { detail: v.violation });
  };

  /* §3.1.2.10：保活非零时，1.5 倍保活时间内收不到任何控制报文就按网络故障断开 */
  const armKeepAlive = (conn) => {
    if (!conn.keepAlive) return;
    conn.deadline = us() + conn.keepAlive * 1_500_000;
    if (conn.timerArmed) return;
    conn.timerArmed = true;
    const wait = () => after(conn.deadline - us(), () => {
      if (conn.closed) return;
      if (us() >= conn.deadline) { conn.timerArmed = false; close(conn, 'keepalive-timeout'); return; }
      wait();
    });
    wait();
  };

  /* ---------------- 入站报文 ---------------- */
  const refuse = (conn, entry, code, reason) => {
    record(connects, 'mqtt-connect', { ...entry, returnCode: code, accepted: false, sessionPresent: false, reason });
    conn.link.write(connack(false, code));
    conn.closed = true; conn.link.close();
  };

  const onConnect = (conn, p) => {
    const entry = { at: us(), clientId: p.clientId ?? null, user: p.username ?? null, protocol: p.protocol, level: p.level };
    /* §3.1.2.2：不支持的协议级别回 0x01 后断开（MQTT-3.1.2-2）。MQTT 5.0 的客户端照样能读懂这个 3.1.1 形状的 CONNACK */
    if (p.unsupportedLevel) { refuse(conn, entry, CONNACK.UNACCEPTABLE_PROTOCOL, p.protocol === 'mqtt-5.0' ? 'MQTT 5.0 is not implemented by the virtual broker' : `protocol level ${p.level} is not supported`); return; }
    let clientId = p.clientId;
    if (clientId === '') {
      /* §3.1.3.1：零长度标识只在 clean session 1 时接受，由服务器分配唯一标识（MQTT-3.1.3-6、-8）；MQTT 3.1 要求 1–23 个字符 */
      if (!p.cleanSession || p.level === 3) { refuse(conn, entry, CONNACK.IDENTIFIER_REJECTED, 'zero-length client identifier'); return; }
      do clientId = `iterb-auto-${++assigned}`; while (sessions.has(clientId) || clients.has(clientId));
      entry.clientId = clientId; entry.assigned = true;
    } else if (p.level === 3 && clientId.length > 23) { refuse(conn, entry, CONNACK.IDENTIFIER_REJECTED, 'MQTT 3.1 client identifiers are 1..23 characters'); return; }
    /* 认证：声明了 users 时必须有用户名且口令对得上；没给用户名是未授权（0x05），用户名或口令不对是 0x04 */
    if (config.users) {
      if (p.username === null) { refuse(conn, entry, CONNACK.NOT_AUTHORIZED, 'the broker requires a user name'); return; }
      if (!Object.hasOwn(config.users, p.username) || p.password === null || !p.password.equals(Buffer.from(config.users[p.username], 'utf8'))) {
        refuse(conn, entry, CONNACK.BAD_USERNAME_OR_PASSWORD, 'unknown user name or wrong password'); return;
      }
    }
    /* §3.1.4：同一标识已有连接时先断开旧连接（MQTT-3.1.4-2），旧连接按非正常断开发布遗嘱 */
    const old = sessions.get(clientId);
    if (old?.conn) close(old.conn, 'taken-over');
    /* clean session 1：丢掉旧会话，开新会话（MQTT-3.1.2-6）；0：有会话就恢复（MQTT-3.1.2-4） */
    let s = sessions.get(clientId);
    const sessionPresent = !p.cleanSession && Boolean(s);
    if (p.cleanSession || !s) {
      s = { clientId, cleanSession: p.cleanSession, subscriptions: new Map(), wildSubs: 0, inflight: new Map(), awaitingRel: new Set(), queue: [], nextPid: 0, conn: null, client: null };
      sessions.set(clientId, s);
    }
    s.cleanSession = p.cleanSession; s.conn = conn;
    conn.session = s; conn.will = p.will; conn.keepAlive = p.keepAlive; conn.connected = true;
    const c = clientRecord(clientId);
    s.client = c;
    Object.assign(c, { connected: true, user: p.username, protocol: p.protocol, cleanSession: p.cleanSession, keepAlive: p.keepAlive, will: p.will ? { topic: p.will.topic, qos: p.will.qos, retain: p.will.retain } : null, disconnect: null });
    c.connects++;
    /* MQTT 3.1 的 CONNACK 首字节保留为 0（没有 Session Present） */
    const present = sessionPresent && p.level !== 3;
    record(connects, 'mqtt-connect', { ...entry, returnCode: CONNACK.ACCEPTED, accepted: true, sessionPresent: present });
    conn.link.write(connack(present, CONNACK.ACCEPTED));
    armKeepAlive(conn);
    /* §4.4：恢复会话时重发未确认的 PUBLISH（DUP 1）与 PUBREL，再发离线期间排队的消息 */
    for (const [packetId, f] of s.inflight) {
      if (f.stage === 'publish') conn.link.write(publishPacket({ topic: f.msg.topic, payload: f.msg.payload, qos: f.qos, retain: f.retain, dup: true, packetId }));
      else conn.link.write(ackPacket(PACKET.PUBREL, packetId));
    }
    const queued = s.queue; s.queue = [];
    for (const q of queued) transmit(s, q.msg, q.qos, q.retain);
  };

  const onPublish = (conn, p) => {
    const s = conn.session;
    const msg = { topic: p.topic, payload: p.payload, qos: p.qos, retain: p.retain };
    if (p.qos === 0) { ingest(msg, s.clientId, 'client'); return; }
    if (p.qos === 1) { ingest(msg, s.clientId, 'client'); conn.link.write(ackPacket(PACKET.PUBACK, p.packetId)); return; }
    /* QoS 2（§4.3.3 方法 A）：第一次收到就分发并记下标识；PUBREL 之前同一标识的 PUBLISH 只回 PUBREC，不重复分发（MQTT-4.3.3-2） */
    if (!s.awaitingRel.has(p.packetId)) { s.awaitingRel.add(p.packetId); ingest(msg, s.clientId, 'client'); }
    conn.link.write(ackPacket(PACKET.PUBREC, p.packetId));
  };

  /* 出站确认完成：标识腾出来了，队列里等标识的消息接着发 */
  const acked = (s, packetId, f) => {
    s.inflight.delete(packetId); f.entry.acked = true; mark();
    if (s.conn && s.queue.length) { const q = s.queue.shift(); transmit(s, q.msg, q.qos, q.retain); }
  };

  const onSubscribe = (conn, p) => {
    const s = conn.session;
    const codes = []; const granted = [];
    for (const { filter, qos } of p.filters) {
      /* 过滤器不合 §4.7 时这一条回失败码 0x80（MQTT 3.1 没有失败码，只能断开） */
      if (topicFilterProblem(filter)) {
        if (conn.protocolLevel === 3) { violate(conn, { violation: `invalid topic filter ${JSON.stringify(filter)}`, section: '§4.7.1' }); return; }
        codes.push(SUBACK_FAILURE); granted.push({ filter, requested: qos, qos: null }); continue;
      }
      /* 同一过滤器的订阅被替换（MQTT-3.8.4-3）；这里支持全部三个 QoS，授予值就是请求值 */
      const existed = s.subscriptions.has(filter);
      s.subscriptions.set(filter, qos);
      if (!existed && (filter.includes('+') || filter.includes('#'))) s.wildSubs++;
      codes.push(qos); granted.push({ filter, requested: qos, qos });
    }
    conn.link.write(suback(p.packetId, codes));
    changed('mqtt-subscribe', { clientId: s.clientId, filters: granted });
    /* §3.3.1.3：新订阅匹配的保留消息以 RETAIN 1 发出，QoS 取两者较小（MQTT-3.3.1-6、-8） */
    for (const { filter, qos } of granted) {
      if (qos === null) continue;
      for (const [topic, r] of retained) if (topicMatches(filter, topic)) transmit(s, { topic, payload: r.payload, qos: r.qos }, Math.min(qos, r.qos), true, r.view);
    }
  };

  const onUnsubscribe = (conn, p) => {
    const s = conn.session;
    for (const filter of p.filters) {
      if (s.subscriptions.delete(filter) && (filter.includes('+') || filter.includes('#'))) s.wildSubs--;
    }
    /* 没有匹配的订阅也照样回 UNSUBACK（MQTT-3.10.4-5） */
    conn.link.write(unsuback(p.packetId));
    changed('mqtt-unsubscribe', { clientId: s.clientId, filters: p.filters });
  };

  const HANDLERS = {
    [PACKET.PUBLISH]: onPublish,
    [PACKET.PUBACK]: (conn, p) => { const f = conn.session.inflight.get(p.packetId); if (f?.qos === 1) acked(conn.session, p.packetId, f); },
    [PACKET.PUBREC]: (conn, p) => {
      const f = conn.session.inflight.get(p.packetId);
      /* §4.3.3：发送方收到 PUBREC 后丢弃消息、转入等 PUBCOMP，并发 PUBREL */
      if (f?.qos !== 2) return;
      f.stage = 'pubrel';
      conn.link.write(ackPacket(PACKET.PUBREL, p.packetId));
    },
    [PACKET.PUBREL]: (conn, p) => { conn.session.awaitingRel.delete(p.packetId); conn.link.write(ackPacket(PACKET.PUBCOMP, p.packetId)); },
    [PACKET.PUBCOMP]: (conn, p) => { const f = conn.session.inflight.get(p.packetId); if (f?.qos === 2 && f.stage === 'pubrel') acked(conn.session, p.packetId, f); },
    [PACKET.SUBSCRIBE]: onSubscribe,
    [PACKET.UNSUBSCRIBE]: onUnsubscribe,
    [PACKET.PINGREQ]: (conn) => { conn.session.client.pings++; conn.link.write(pingresp()); },
    [PACKET.DISCONNECT]: (conn) => close(conn, 'client', { graceful: true }),
  };

  const onPacket = (conn, p) => {
    if (!conn.connected) {
      /* 第一个报文必须是 CONNECT（MQTT-3.1.0-1） */
      if (p.type !== PACKET.CONNECT) { violate(conn, { violation: `the first packet is ${packetName(p.type)}, not CONNECT`, section: '§3.1' }); return; }
      conn.protocolLevel = p.level;
      onConnect(conn, p);
      return;
    }
    /* 第二个 CONNECT 是协议违规（MQTT-3.1.0-2） */
    if (p.type === PACKET.CONNECT) { violate(conn, { violation: 'a second CONNECT on the same connection', section: '§3.1' }); return; }
    armKeepAlive(conn);
    HANDLERS[p.type](conn, p);
  };

  return {
    /** 一条新的网络连接（broker 端口上已建立的 TCP）：返回字节入口与“对方关闭”的通知。 */
    accept(link) {
      const conn = { link, pending: [], pendingLen: 0, need: 0, connected: false, closed: false, session: null, will: null, keepAlive: 0, deadline: 0, timerArmed: false, protocolLevel: null };
      const drainBuffer = (buf) => {
        let at = 0;
        while (!conn.closed && at < buf.length) {
          const slice = at === 0 ? buf : buf.subarray(at);
          const d = decodePacket(slice);
          if (d === null) {
            conn.pending.push(slice);
            conn.pendingLen = slice.length;
            conn.need = peekPacketNeed(conn.pending, conn.pendingLen);
            return;
          }
          if (d.violation) {
            /* 协议名都不是 MQTT 的 CONNECT：服务器可以不回 CONNACK 直接断开（§3.1.2.1） */
            violate(conn, d);
            return;
          }
          at += d.length;
          onPacket(conn, d.packet);
        }
      };
      return {
        data(bytes) {
          if (conn.closed || !bytes.length) return;
          if (conn.pendingLen === 0) { drainBuffer(bytes); return; }
          conn.pending.push(bytes);
          conn.pendingLen += bytes.length;
          if (conn.need === 0) conn.need = peekPacketNeed(conn.pending, conn.pendingLen);
          if (conn.need === 0 || (conn.need > 0 && conn.pendingLen < conn.need)) return;
          const buf = conn.pending.length === 1 ? conn.pending[0] : Buffer.concat(conn.pending, conn.pendingLen);
          conn.pending.length = 0; conn.pendingLen = 0; conn.need = 0;
          drainBuffer(buf);
        },
        /** 对方关了或复位了 TCP：没有 DISCONNECT 就是非正常断开（§3.1.2.5 发布遗嘱） */
        closed() { close(conn, 'network', { closeLink: false }); },
        get connected() { return conn.connected && !conn.closed; },
      };
    },

    /** 场景里的外部客户端发布一条消息（mqtt-publish 动作）：broker 照常记录、保留、分发；记录的 clientId 为 null、via 'action'。 */
    publish(a) {
      ingest({ topic: a.topic, payload: payloadOf(a), qos: a.qos ?? 0, retain: a.retain ?? false }, null, 'action');
    },

    /* A scenario can drop selected TCP links while leaving the LAN, listeners and persistent sessions up. */
    disconnect({ clientId }) {
      const selected = clientId === undefined ? [...sessions.values()] : [sessions.get(clientId)];
      const connections = selected.filter((s) => s?.conn).map((s) => s.conn);
      dropConnections(connections, 'scenario');
      for (const conn of connections) conn.link.reset();
      changed('mqtt-disconnect-action', { clientId: clientId ?? null, disconnected: connections.length });
    },

    /** 局域网撤下（wifi-ap 断电）：所有网络连接按非正常断开结束；broker 本身的保留消息与持久会话照旧。 */
    dropAll(reason) {
      dropConnections([...sessions.values()].filter((s) => s.conn).map((s) => s.conn), reason);
    },

    state() {
      const clientList = [];
      for (const c of clients.values()) clientList.push({ ...c });
      const subList = [];
      for (const s of sessions.values()) {
        const cid = s.clientId;
        for (const [filter, qos] of s.subscriptions) subList.push({ clientId: cid, filter, qos });
      }
      const topicObj = {};
      for (const [topic, t] of topics) topicObj[topic] = { count: t.count, last: t.last };
      const retainedObj = {};
      for (const [topic, r] of retained) retainedObj[topic] = { ...r.view, qos: r.qos, at: r.at, clientId: r.clientId };
      return {
        clients: clientList,
        subscriptions: subList,
        published: published.items, delivered: delivered.items, connects: connects.items, violations: violations.items,
        topics: topicObj,
        retained: retainedObj,
        dropped: { published: published.dropped, delivered: delivered.dropped, connects: connects.dropped, violations: violations.dropped, queued: queueDropped },
      };
    },
  };
}
