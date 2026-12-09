/**
 * [INPUT]: 无依赖（node:buffer 的 isUtf8）；报文格式依据 OASIS MQTT Version 3.1.1（2014-10-29，下文 §x 均指它），MQTT 3.1（"MQIsdp"，级别 3）只在它与 3.1.1 不同处另注。
 * [OUTPUT]: 对外提供 MQTT 常量（PACKET、CONNACK、SUBACK_FAILURE、PROTOCOLS）、decodePacket(bytes) → 一个完整控制报文 | null（未收全）| {violation}、
 *           服务器方向的编码 connack / suback / unsuback / publishPacket / ackPacket（PUBACK/PUBREC/PUBREL/PUBCOMP）/ pingresp，客户端方向的 connectPacket / subscribePacket / unsubscribePacket（单元测试与对端模型共用），
 *           主题规则 topicNameProblem / topicFilterProblem（§4.7）与 topicMatches(filter, name)。
 * [POS]: sim/devices/net 的 MQTT 报文纯函数：只做字节编解码与规范要求的格式校验，不持有会话；违反规范的报文返回 {violation, section}，
 *        由 broker 按规范“关闭网络连接”处理（§4.8），这里不抛异常、不猜意图。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { isUtf8 } from 'node:buffer';

/* §2.2.1 控制报文类型 */
export const PACKET = Object.freeze({
  CONNECT: 1, CONNACK: 2, PUBLISH: 3, PUBACK: 4, PUBREC: 5, PUBREL: 6, PUBCOMP: 7,
  SUBSCRIBE: 8, SUBACK: 9, UNSUBSCRIBE: 10, UNSUBACK: 11, PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14,
});
/* §3.2.2.3 CONNACK 返回码 */
export const CONNACK = Object.freeze({ ACCEPTED: 0, UNACCEPTABLE_PROTOCOL: 1, IDENTIFIER_REJECTED: 2, SERVER_UNAVAILABLE: 3, BAD_USERNAME_OR_PASSWORD: 4, NOT_AUTHORIZED: 5 });
/* §3.9.3 SUBACK 失败码 */
export const SUBACK_FAILURE = 0x80;
/* §3.1.2.1–2：协议名 → 级别 → 结果里的协议名。3.1.1 是 "MQTT" 级别 4；3.1 是 "MQIsdp" 级别 3（报文格式与 3.1.1 相同，差异见各处注释）；
 * "MQTT" 级别 5 是 MQTT 5.0：可变头多了属性，这里不实现，按 §3.1.2.2 回 CONNACK 0x01 后断开 */
export const PROTOCOLS = Object.freeze({ MQTT: Object.freeze({ 4: 'mqtt-3.1.1', 5: 'mqtt-5.0' }), MQIsdp: Object.freeze({ 3: 'mqtt-3.1' }) });
export const SUPPORTED_LEVELS = Object.freeze({ MQTT: 4, MQIsdp: 3 });

/* §2.2.2：除 PUBLISH 外各报文的固定头标志是保留值，PUBREL / SUBSCRIBE / UNSUBSCRIBE 为 0010，其余为 0000；不对就必须关闭连接（MQTT-2.2.2-2） */
const RESERVED_FLAGS = { [PACKET.PUBREL]: 2, [PACKET.SUBSCRIBE]: 2, [PACKET.UNSUBSCRIBE]: 2 };
const MAX_REMAINING = 268_435_455; // §2.2.3：四字节变长编码的上限

const violation = (text, section) => ({ violation: text, section });

/* §2.2.3 剩余长度：每字节低 7 位，最高位是续位，最多 4 字节。未收全返回 null */
function remainingLength(bytes, at) {
  const len = bytes.length;
  if (at >= len) return null;
  let b = bytes[at];
  if (b < 0x80) return { value: b, bytes: 1 };
  let value = b & 0x7f;
  if (at + 1 >= len) return null;
  b = bytes[at + 1];
  value |= (b & 0x7f) << 7;
  if (b < 0x80) return { value, bytes: 2 };
  if (at + 2 >= len) return null;
  b = bytes[at + 2];
  value |= (b & 0x7f) << 14;
  if (b < 0x80) return { value, bytes: 3 };
  if (at + 3 >= len) return null;
  b = bytes[at + 3];
  if (b >= 0x80) return { malformed: true };
  return { value: value | ((b & 0x7f) << 21), bytes: 4 };
}

function remainingLengthSize(n) {
  if (n < 128) return 1;
  if (n < 16384) return 2;
  if (n < 2097152) return 3;
  return 4;
}

function writeRemainingLength(buf, pos, n) {
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n > 0) b |= 0x80;
    buf[pos++] = b;
  } while (n > 0);
  return pos;
}

export function encodeLength(n) {
  if (!Number.isInteger(n) || n < 0 || n > MAX_REMAINING) throw new RangeError(`MQTT remaining length ${n} is outside 0..${MAX_REMAINING}`);
  const out = Buffer.allocUnsafe(remainingLengthSize(n));
  writeRemainingLength(out, 0, n);
  return out;
}

const EMPTY_BUF = Buffer.alloc(0);

/* §1.5.3 UTF-8 编码字符串：2 字节长度 + 字节 */
export function utf8String(s) {
  const byteLen = Buffer.byteLength(s, 'utf8');
  const out = Buffer.allocUnsafe(2 + byteLen);
  out.writeUInt16BE(byteLen, 0);
  out.write(s, 2, byteLen, 'utf8');
  return out;
}

/* 可变头 / 载荷的顺序读取：越界即格式错误（报文声明的长度装不下它自己的字段） */
function reader(body) {
  let at = 0; let bad = null;
  const need = (n) => { if (bad) return false; if (at + n > body.length) { bad = violation('the packet is shorter than its fields', '§2.2.3'); return false; } return true; };
  return {
    get problem() { return bad; },
    get left() { return body.length - at; },
    u8() { if (!need(1)) return 0; return body[at++]; },
    u16() { if (!need(2)) return 0; const v = body.readUInt16BE(at); at += 2; return v; },
    bytes() { const n = this.u16(); if (!need(n)) return EMPTY_BUF; const v = Buffer.from(body.subarray(at, at + n)); at += n; return v; },
    /* §1.5.3：必须是格式正确的 UTF-8，且不含 U+0000（MQTT-1.5.3-1、MQTT-1.5.3-2） */
    string() {
      const n = this.u16();
      if (!need(n)) return '';
      const raw = body.subarray(at, at + n);
      at += n;
      if (!isUtf8(raw)) { bad = violation('a UTF-8 string field is not well-formed UTF-8', '§1.5.3'); return ''; }
      const text = raw.toString('utf8');
      if (text.includes('\u0000')) { bad = violation('a UTF-8 string field contains U+0000', '§1.5.3'); return ''; }
      return text;
    },
    rest() { const v = Buffer.from(body.subarray(at)); at = body.length; return v; },
  };
}

/* §3.1 CONNECT。协议级别不受支持时只读到级别为止（后面的格式随版本不同），交给 broker 回 CONNACK 0x01 */
function decodeConnect(body) {
  const r = reader(body);
  const name = r.string(); const level = r.u8();
  if (r.problem) return r.problem;
  if (!Object.hasOwn(PROTOCOLS, name)) return { ...violation(`protocol name ${JSON.stringify(name)} is not MQTT`, '§3.1.2.1'), protocolName: name };
  if (SUPPORTED_LEVELS[name] !== level) return { type: PACKET.CONNECT, protocolName: name, level, protocol: PROTOCOLS[name][level] ?? null, unsupportedLevel: true };
  const flags = r.u8(); const keepAlive = r.u16();
  if (flags & 0x01) return violation('the reserved CONNECT flag is not zero', '§3.1.2.3');
  const cleanSession = Boolean(flags & 0x02); const willFlag = Boolean(flags & 0x04); const willQos = (flags >> 3) & 3; const willRetain = Boolean(flags & 0x20);
  const hasPassword = Boolean(flags & 0x40); const hasUser = Boolean(flags & 0x80);
  if (!willFlag && (willQos !== 0 || willRetain)) return violation('Will QoS / Will Retain are set without the Will Flag', '§3.1.2.6');
  if (willQos === 3) return violation('Will QoS is 3', '§3.1.2.6');
  if (hasPassword && !hasUser) return violation('the Password Flag is set without the User Name Flag', '§3.1.2.9');
  const clientId = r.string();
  const will = willFlag ? { topic: r.string(), payload: r.bytes(), qos: willQos, retain: willRetain } : null;
  const username = hasUser ? r.string() : null;
  const password = hasPassword ? r.bytes() : null;
  if (r.problem) return r.problem;
  if (r.left) return violation('CONNECT has bytes after its payload fields', '§3.1.3');
  if (will) { const p = topicNameProblem(will.topic); if (p) return violation(`Will Topic: ${p}`, '§3.1.3.2'); }
  return { type: PACKET.CONNECT, protocolName: name, level, protocol: PROTOCOLS[name][level], cleanSession, keepAlive, clientId, will, username, password };
}

/* §3.3 PUBLISH：标志 DUP(3) QoS(2–1) RETAIN(0) */
function decodePublish(flags, bytes, start, end) {
  const qos = (flags >> 1) & 3; const dup = Boolean(flags & 8); const retain = Boolean(flags & 1);
  if (qos === 3) return violation('PUBLISH QoS is 3', '§3.3.1.2');
  if (qos === 0 && dup) return violation('DUP is set on a QoS 0 PUBLISH', '§3.3.1.1');
  if (end - start < 2) return violation('the packet is shorter than its fields', '§2.2.3');
  const topicLen = (bytes[start] << 8) | bytes[start + 1];
  const topicStart = start + 2;
  let at = topicStart + topicLen;
  if (at > end) return violation('the packet is shorter than its fields', '§2.2.3');
  const rawTopic = bytes.subarray(topicStart, at);
  if (!isUtf8(rawTopic)) return violation('a UTF-8 string field is not well-formed UTF-8', '§1.5.3');
  const isBuf = Buffer.isBuffer(bytes);
  const topic = isBuf ? bytes.toString('utf8', topicStart, at) : Buffer.from(rawTopic.buffer, rawTopic.byteOffset, rawTopic.byteLength).toString('utf8');
  if (topic.includes('\u0000')) return violation('a UTF-8 string field contains U+0000', '§1.5.3');
  let packetId = null;
  if (qos > 0) {
    if (at + 2 > end) return violation('the packet is shorter than its fields', '§2.2.3');
    packetId = (bytes[at] << 8) | bytes[at + 1];
    at += 2;
  }
  const p = topicNameProblem(topic);
  if (p) return violation(`Topic Name: ${p}`, '§3.3.2.1');
  if (packetId === 0) return violation('Packet Identifier is 0', '§2.3.1');
  const payloadLen = end - at;
  const payload = Buffer.allocUnsafe(payloadLen);
  if (payloadLen) {
    if (isBuf) bytes.copy(payload, 0, at, end);
    else payload.set(bytes.subarray(at, end), 0);
  }
  return { type: PACKET.PUBLISH, dup, qos, retain, topic, packetId, payload };
}

function decodeSubscribe(body) {
  const r = reader(body);
  const packetId = r.u16(); const filters = [];
  while (!r.problem && r.left > 0) {
    const filter = r.string(); const options = r.u8();
    /* §3.8.3.1：请求 QoS 字节高 6 位保留，必须为 0；QoS 不能是 3（MQTT-3-8.3-4） */
    if (!r.problem && (options & 0xfc || (options & 3) === 3)) return violation('a requested QoS byte is not 0, 1 or 2', '§3.8.3.1');
    filters.push({ filter, qos: options & 3 });
  }
  if (r.problem) return r.problem;
  if (packetId === 0) return violation('Packet Identifier is 0', '§2.3.1');
  if (!filters.length) return violation('SUBSCRIBE carries no topic filter', '§3.8.3');
  return { type: PACKET.SUBSCRIBE, packetId, filters };
}

function decodeUnsubscribe(body) {
  const r = reader(body);
  const packetId = r.u16(); const filters = [];
  while (!r.problem && r.left > 0) filters.push(r.string());
  if (r.problem) return r.problem;
  if (packetId === 0) return violation('Packet Identifier is 0', '§2.3.1');
  if (!filters.length) return violation('UNSUBSCRIBE carries no topic filter', '§3.10.3');
  return { type: PACKET.UNSUBSCRIBE, packetId, filters };
}

/* 只带报文标识符的确认报文：剩余长度恰好 2（§3.4–3.7） */
function decodeAck(type, bytes, start, end) {
  if (end - start !== 2) return violation(`${packetName(type)} must have a remaining length of 2`, '§3.4–3.7');
  const packetId = (bytes[start] << 8) | bytes[start + 1];
  return packetId === 0 ? violation('Packet Identifier is 0', '§2.3.1') : { type, packetId };
}

const NAMES = Object.fromEntries(Object.entries(PACKET).map(([k, v]) => [v, k]));
export const packetName = (type) => NAMES[type] ?? `type ${type}`;
const finish = (p, length) => (p.violation ? p : { packet: p, length });

/**
 * 字节流开头的一个完整控制报文（服务器视角：解码客户端可以发的报文）：{packet, length}；未收全返回 null；违反规范返回 {violation, section}。
 * 只有客户端到服务器方向的报文会被接受：CONNACK、SUBACK、UNSUBACK、PINGRESP 与保留类型 0 / 15 都是违规（§2.2.1）。
 */
export function decodePacket(bytes) {
  const blen = bytes.length;
  if (blen < 2) return null;
  const b1 = bytes[1];
  let bodyStart;
  let total;
  if (b1 < 0x80) {
    bodyStart = 2;
    total = 2 + b1;
  } else {
    const len = remainingLength(bytes, 1);
    if (len === null) return null;
    if (len.malformed) return violation('Remaining Length uses more than four bytes', '§2.2.3');
    bodyStart = 1 + len.bytes;
    total = bodyStart + len.value;
  }
  if (blen < total) return null;
  const b0 = bytes[0];
  const type = b0 >> 4;
  const flags = b0 & 0x0f;
  if (type === PACKET.PUBLISH) return finish(decodePublish(flags, bytes, bodyStart, total), total);
  if (flags !== (RESERVED_FLAGS[type] ?? 0)) return violation(`${packetName(type)} has invalid fixed-header flags`, '§2.2.2');
  switch (type) {
    case PACKET.PUBACK: case PACKET.PUBREC: case PACKET.PUBREL: case PACKET.PUBCOMP:
      return finish(decodeAck(type, bytes, bodyStart, total), total);
    case PACKET.PINGREQ: case PACKET.DISCONNECT:
      return total !== bodyStart ? violation(`${packetName(type)} must have a remaining length of 0`, '§3.12 / §3.14') : { packet: { type }, length: total };
    case PACKET.CONNECT: return finish(decodeConnect(bytes.subarray(bodyStart, total)), total);
    case PACKET.SUBSCRIBE: return finish(decodeSubscribe(bytes.subarray(bodyStart, total)), total);
    case PACKET.UNSUBSCRIBE: return finish(decodeUnsubscribe(bytes.subarray(bodyStart, total)), total);
    default: return violation(`a client must not send ${packetName(type)}`, '§2.2.1');
  }
}

/* ---------------- 服务器发出的报文 ---------------- */
/* §3.2：确认标志只有 Session Present（bit 0）；MQTT 3.1 的这一字节整个保留，必须为 0 */
export function connack(sessionPresent, returnCode) {
  const out = Buffer.allocUnsafe(4);
  out[0] = PACKET.CONNACK << 4; out[1] = 2; out[2] = sessionPresent ? 1 : 0; out[3] = returnCode;
  return out;
}
export function suback(packetId, codes) {
  const bodyLen = 2 + codes.length;
  const out = Buffer.allocUnsafe(1 + remainingLengthSize(bodyLen) + bodyLen);
  out[0] = PACKET.SUBACK << 4;
  let pos = writeRemainingLength(out, 1, bodyLen);
  out.writeUInt16BE(packetId, pos); pos += 2;
  for (let i = 0; i < codes.length; i++) out[pos++] = codes[i];
  return out;
}
export function unsuback(packetId) {
  const out = Buffer.allocUnsafe(4);
  out[0] = PACKET.UNSUBACK << 4; out[1] = 2; out.writeUInt16BE(packetId, 2);
  return out;
}
export function pingresp() {
  const out = Buffer.allocUnsafe(2);
  out[0] = PACKET.PINGRESP << 4; out[1] = 0;
  return out;
}
/* PUBACK / PUBREC / PUBCOMP 标志 0000，PUBREL 0010（§3.6.1） */
export function ackPacket(type, packetId) {
  const out = Buffer.allocUnsafe(4);
  out[0] = (type << 4) | (RESERVED_FLAGS[type] ?? 0); out[1] = 2; out.writeUInt16BE(packetId, 2);
  return out;
}
export function publishPacket({ topic, payload, qos, retain, dup = false, packetId = null }) {
  const topicBytes = Buffer.byteLength(topic, 'utf8');
  const payloadLen = payload.length;
  const bodyLen = 2 + topicBytes + (qos > 0 ? 2 : 0) + payloadLen;
  if (bodyLen > MAX_REMAINING) throw new RangeError(`MQTT remaining length ${bodyLen} is outside 0..${MAX_REMAINING}`);
  const out = Buffer.allocUnsafe(1 + remainingLengthSize(bodyLen) + bodyLen);
  out[0] = (PACKET.PUBLISH << 4) | (dup ? 8 : 0) | (qos << 1) | (retain ? 1 : 0);
  let pos = writeRemainingLength(out, 1, bodyLen);
  out.writeUInt16BE(topicBytes, pos); pos += 2;
  out.write(topic, pos, topicBytes, 'utf8'); pos += topicBytes;
  if (qos > 0) { out.writeUInt16BE(packetId, pos); pos += 2; }
  if (payloadLen) {
    if (Buffer.isBuffer(payload)) payload.copy(out, pos);
    else out.set(payload, pos);
  }
  return out;
}

/* ---------------- 客户端发出的报文（对端模型与测试用） ---------------- */
function writeUtf8Field(out, pos, s, byteLen) {
  out.writeUInt16BE(byteLen, pos);
  if (byteLen) out.write(s, pos + 2, byteLen, 'utf8');
  return pos + 2 + byteLen;
}

export function connectPacket({ protocolName = 'MQTT', level = 4, clientId = '', cleanSession = true, keepAlive = 60, will = null, username = null, password = null }) {
  const flags = (cleanSession ? 2 : 0) | (will ? 4 | (will.qos << 3) | (will.retain ? 0x20 : 0) : 0) | (password !== null ? 0x40 : 0) | (username !== null ? 0x80 : 0);
  const protoLen = Buffer.byteLength(protocolName, 'utf8');
  const idLen = Buffer.byteLength(clientId, 'utf8');
  let willTopicLen = 0;
  let willPayload = null;
  if (will) {
    willTopicLen = Buffer.byteLength(will.topic, 'utf8');
    willPayload = Buffer.isBuffer(will.payload) ? will.payload : Buffer.from(will.payload);
  }
  const userLen = username !== null ? Buffer.byteLength(username, 'utf8') : 0;
  const passBuf = password !== null ? (Buffer.isBuffer(password) ? password : Buffer.from(password)) : null;
  const bodyLen = 2 + protoLen + 4 + 2 + idLen
    + (will ? 2 + willTopicLen + 2 + willPayload.length : 0)
    + (username !== null ? 2 + userLen : 0)
    + (passBuf !== null ? 2 + passBuf.length : 0);
  if (bodyLen > MAX_REMAINING) throw new RangeError(`MQTT remaining length ${bodyLen} is outside 0..${MAX_REMAINING}`);
  const out = Buffer.allocUnsafe(1 + remainingLengthSize(bodyLen) + bodyLen);
  out[0] = PACKET.CONNECT << 4;
  let pos = writeRemainingLength(out, 1, bodyLen);
  pos = writeUtf8Field(out, pos, protocolName, protoLen);
  out[pos++] = level;
  out[pos++] = flags;
  out.writeUInt16BE(keepAlive, pos); pos += 2;
  pos = writeUtf8Field(out, pos, clientId, idLen);
  if (will) {
    pos = writeUtf8Field(out, pos, will.topic, willTopicLen);
    out.writeUInt16BE(willPayload.length, pos); pos += 2;
    if (willPayload.length) { willPayload.copy(out, pos); pos += willPayload.length; }
  }
  if (username !== null) pos = writeUtf8Field(out, pos, username, userLen);
  if (passBuf !== null) {
    out.writeUInt16BE(passBuf.length, pos); pos += 2;
    if (passBuf.length) passBuf.copy(out, pos);
  }
  return out;
}

export function subscribePacket(packetId, filters) {
  const n = filters.length;
  const lens = new Array(n);
  let bodyLen = 2;
  for (let i = 0; i < n; i++) {
    const flen = Buffer.byteLength(filters[i].filter, 'utf8');
    lens[i] = flen;
    bodyLen += 2 + flen + 1;
  }
  if (bodyLen > MAX_REMAINING) throw new RangeError(`MQTT remaining length ${bodyLen} is outside 0..${MAX_REMAINING}`);
  const out = Buffer.allocUnsafe(1 + remainingLengthSize(bodyLen) + bodyLen);
  out[0] = (PACKET.SUBSCRIBE << 4) | 2;
  let pos = writeRemainingLength(out, 1, bodyLen);
  out.writeUInt16BE(packetId, pos); pos += 2;
  for (let i = 0; i < n; i++) {
    pos = writeUtf8Field(out, pos, filters[i].filter, lens[i]);
    out[pos++] = filters[i].qos;
  }
  return out;
}

export function unsubscribePacket(packetId, filters) {
  const n = filters.length;
  const lens = new Array(n);
  let bodyLen = 2;
  for (let i = 0; i < n; i++) {
    const flen = Buffer.byteLength(filters[i], 'utf8');
    lens[i] = flen;
    bodyLen += 2 + flen;
  }
  if (bodyLen > MAX_REMAINING) throw new RangeError(`MQTT remaining length ${bodyLen} is outside 0..${MAX_REMAINING}`);
  const out = Buffer.allocUnsafe(1 + remainingLengthSize(bodyLen) + bodyLen);
  out[0] = (PACKET.UNSUBSCRIBE << 4) | 2;
  let pos = writeRemainingLength(out, 1, bodyLen);
  out.writeUInt16BE(packetId, pos); pos += 2;
  for (let i = 0; i < n; i++) pos = writeUtf8Field(out, pos, filters[i], lens[i]);
  return out;
}

export function pingreq() {
  const out = Buffer.allocUnsafe(2);
  out[0] = PACKET.PINGREQ << 4; out[1] = 0;
  return out;
}
export function disconnect() {
  const out = Buffer.allocUnsafe(2);
  out[0] = PACKET.DISCONNECT << 4; out[1] = 0;
  return out;
}

/* 服务器发给客户端的报文的解码（测试与对端模型读 broker 的输出）：PUBLISH 用同一套规则，其余按固定格式 */
export function decodeServerPacket(bytes) {
  const blen = bytes.length;
  if (blen < 2) return null;
  const b1 = bytes[1];
  let bodyStart;
  let length;
  if (b1 < 0x80) {
    bodyStart = 2;
    length = 2 + b1;
  } else {
    const len = remainingLength(bytes, 1);
    if (len === null || len.malformed) return null;
    bodyStart = 1 + len.bytes;
    length = bodyStart + len.value;
  }
  if (blen < length) return null;
  const type = bytes[0] >> 4; const flags = bytes[0] & 0x0f;
  if (type === PACKET.PUBLISH) return { packet: decodePublish(flags, bytes, bodyStart, length), length };
  if (type === PACKET.CONNACK) return { packet: { type, sessionPresent: Boolean(bytes[bodyStart] & 1), returnCode: bytes[bodyStart + 1] }, length };
  if (type === PACKET.SUBACK) return { packet: { type, packetId: (bytes[bodyStart] << 8) | bytes[bodyStart + 1], codes: [...bytes.subarray(bodyStart + 2, length)] }, length };
  if (type === PACKET.PINGRESP) return { packet: { type }, length };
  return { packet: { type, packetId: length - bodyStart >= 2 ? (bytes[bodyStart] << 8) | bytes[bodyStart + 1] : null }, length };
}

/* ---------------- 主题（§4.7） ---------------- */
/* 主题名：至少一个字符（MQTT-4.7.3-1），不含通配符（MQTT-3.3.2-2）；U+0000 已在字符串解码时拒绝 */
export function topicNameProblem(name) {
  if (typeof name !== 'string' || name.length === 0) return 'a topic name must be at least one character long';
  if (name.includes('+') || name.includes('#')) return 'a topic name must not contain wildcard characters';
  if (name.length > 21845 && Buffer.byteLength(name) > 65535) return 'a topic name is longer than 65535 bytes';
  return null;
}

/* 主题过滤器：'#' 只能单独占最后一级（MQTT-4.7.1-2），'+' 必须占满一级（MQTT-4.7.1-3），至少一个字符（MQTT-4.7.3-1） */
export function topicFilterProblem(filter) {
  if (typeof filter !== 'string' || filter.length === 0) return 'a topic filter must be at least one character long';
  if (filter.length > 21845 && Buffer.byteLength(filter) > 65535) return 'a topic filter is longer than 65535 bytes';
  const levels = filter.split('/');
  for (let i = 0; i < levels.length; i++) {
    const level = levels[i];
    if (level.includes('#') && (level !== '#' || i !== levels.length - 1)) return "'#' must occupy the last level on its own";
    if (level.includes('+') && level !== '+') return "'+' must occupy an entire level";
  }
  return null;
}

/* §4.7.1–4.7.2：'+' 匹配恰好一级（可以是空级），'#' 匹配父级本身与任意多级子级；以 '$' 开头的主题名不被首级通配符匹配（MQTT-4.7.2-1） */
export function topicMatches(filter, name) {
  const f0 = filter.charCodeAt(0);
  if (name.charCodeAt(0) === 36 /* '$' */ && (f0 === 43 /* '+' */ || f0 === 35 /* '#' */)) return false;
  if (filter === name) return true;
  const flen = filter.length;
  const nlen = name.length;
  let fp = 0;
  let np = 0;
  let nDone = false;
  for (;;) {
    let fSlash = filter.indexOf('/', fp);
    const fEnd = fSlash < 0 ? flen : fSlash;
    const fSegLen = fEnd - fp;
    if (fSegLen === 1 && filter.charCodeAt(fp) === 35 /* '#' */) return true;
    if (nDone) return false;
    let nSlash = name.indexOf('/', np);
    const nEnd = nSlash < 0 ? nlen : nSlash;
    if (!(fSegLen === 1 && filter.charCodeAt(fp) === 43 /* '+' */)) {
      if (fSegLen !== nEnd - np) return false;
      for (let k = 0; k < fSegLen; k++) {
        if (filter.charCodeAt(fp + k) !== name.charCodeAt(np + k)) return false;
      }
    }
    const fHasMore = fSlash >= 0;
    const nHasMore = nSlash >= 0;
    if (!fHasMore) return !nHasMore;
    fp = fSlash + 1;
    if (nHasMore) np = nSlash + 1;
    else nDone = true;
  }
}
