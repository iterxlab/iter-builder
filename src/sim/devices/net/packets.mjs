/**
 * [INPUT]: 无依赖；报文格式依据 RFC 791/768/793/826/792/1035，NTP 依据 RFC 5905，TLS 记录与 ClientHello 依据 RFC 8446 §4.1.2 / RFC 6066 §3（SNI），HTTP 请求行依据 RFC 9112 §3 / RFC 9110 §5.6.2，MQTT CONNECT 依据 MQTT 3.1.1 §2–3.1 / MQTT 5.0 §2–3.1。
 * [OUTPUT]: 对外提供 parseFrame、arpReply、arpFrame（请求 / 应答 / 免费 ARP）、arpSenderMac、ipv4Frame、udpPayload、tcpPayload（可给接收窗口与 SYN 的 MSS 选项）、mssOption(tcpBytes)（SYN 里的 MSS 选项，没有为 null）、icmpEchoRequest、icmpEchoReply、dnsQuery(id, name)、dnsReply(bytes)（客户端一侧）、dnsAnswer(query, lookup)、ntpReply(request, utcUs)、ntpTimestamp、tlsClientHello(bytes)、httpRequestStart(bytes)、httpUpgrade(head)（请求头里 Upgrade 要求的协议，小写；没有为 null）、mqttConnect(bytes)、clientProtocol(bytes)（首段字节认协议，认不出为 null）、MAC/IP 工具。
 * [POS]: sim/devices/net 的报文纯函数；只做字节编解码与校验和，不持有连接状态。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export const ETH = { IP: 0x0800, ARP: 0x0806 };
export const PROTO = { ICMP: 1, TCP: 6, UDP: 17 };
export const TCP_FLAG = { FIN: 1, SYN: 2, RST: 4, PSH: 8, ACK: 16 };
const ETH_HEADER = 14;
const IP_HEADER = 20;
const TCP_HEADER = 20;
const UDP_HEADER = 8;

const EMPTY_BUF = Buffer.alloc(0);
const ZERO_MAC = Buffer.alloc(6);
const BCAST_MAC = Buffer.alloc(6, 0xff);

export const ipText = (b) => `${b[0]}.${b[1]}.${b[2]}.${b[3]}`;
export function ipBytes(text) {
  const out = Buffer.allocUnsafe(4);
  let octet = 0; let val = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 46 /* '.' */) { out[octet++] = val; val = 0; }
    else val = val * 10 + (c - 48);
  }
  out[octet] = val;
  return out;
}

function sumRange(buf, start, end, init = 0) {
  let sum = init;
  let i = start;
  const limit = end - 1;
  for (; i < limit; i += 2) sum += (buf[i] << 8) | buf[i + 1];
  if (i < end) sum += buf[i] << 8;
  return sum;
}

function foldChecksum(sum) {
  while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
  return ~sum & 0xffff;
}

function checksum(buf) {
  return foldChecksum(sumRange(buf, 0, buf.length, 0));
}

/* 伪首部固定 12 字节（偶数长度），直接累加进校验和，免分配 pseudo 与 Buffer.concat 整段拷贝 */
const transportChecksum = (src, dst, proto, segment) => {
  const pseudoSum = ((src[0] << 8) | src[1])
    + ((src[2] << 8) | src[3])
    + ((dst[0] << 8) | dst[1])
    + ((dst[2] << 8) | dst[3])
    + proto
    + segment.length;
  return foldChecksum(sumRange(segment, 0, segment.length, pseudoSum));
};

export function parseFrame(frame) {
  const type = (frame[12] << 8) | frame[13];
  const dstMac = frame.subarray(0, 6);
  const srcMac = frame.subarray(6, 12);
  if (type === ETH.IP) {
    const headerLength = (frame[14] & 0x0f) * 4;
    const total = (frame[16] << 8) | frame[17];
    return { dstMac, srcMac, type, ip: { proto: frame[23], src: frame.subarray(26, 30), dst: frame.subarray(30, 34), payload: frame.subarray(ETH_HEADER + headerLength, ETH_HEADER + total) } };
  }
  if (type === ETH.ARP) {
    return { dstMac, srcMac, type, arp: { op: (frame[20] << 8) | frame[21], senderIp: frame.subarray(28, 32), targetIp: frame.subarray(38, 42) } };
  }
  return { dstMac, srcMac, type };
}

export function parseUdp(payload) {
  return { srcPort: payload.readUInt16BE(0), dstPort: payload.readUInt16BE(2), data: payload.subarray(UDP_HEADER) };
}

export function parseTcp(payload) {
  const dataOffset = (payload[12] >> 4) * 4;
  return { srcPort: payload.readUInt16BE(0), dstPort: payload.readUInt16BE(2), seq: payload.readUInt32BE(4), ack: payload.readUInt32BE(8), flags: payload[13], data: payload.subarray(dataOffset) };
}

/* MSS 选项（kind 2，长度 4）：SYN-ACK 里对方能收的最大段 */
export function mssOption(tcp) {
  const header = (tcp[12] >> 4) * 4;
  for (let at = 20; at < header;) {
    const kind = tcp[at];
    if (kind === 0) break;
    if (kind === 1) { at++; continue; }
    if (kind === 2 && tcp[at + 1] === 4) return tcp.readUInt16BE(at + 2);
    at += Math.max(2, tcp[at + 1]);
  }
  return null;
}

export function arpReply(request, requestFrame, hostMac) {
  const out = Buffer.alloc(42);
  requestFrame.copy(out, 0, 6, 12); hostMac.copy(out, 6); out.writeUInt16BE(ETH.ARP, 12);
  requestFrame.copy(out, 14, 14, 20); out.writeUInt16BE(2, 20);
  hostMac.copy(out, 22); request.targetIp.copy(out, 28);
  requestFrame.copy(out, 32, 22, 28); request.senderIp.copy(out, 38);
  return out;
}

export function ipv4Frame({ dstMac, srcMac, src, dst, proto, payload }) {
  const out = Buffer.allocUnsafe(ETH_HEADER + IP_HEADER + payload.length);
  dstMac.copy(out, 0, 0, 6);
  srcMac.copy(out, 6, 0, 6);
  out[12] = ETH.IP >> 8;
  out[13] = ETH.IP & 0xff;
  /* IPv4 20 字节首部（偏移 14..33） */
  out[14] = 0x45;
  out[15] = 0;
  const totalLen = IP_HEADER + payload.length;
  out[16] = totalLen >> 8;
  out[17] = totalLen & 0xff;
  out[18] = 0; out[19] = 0; out[20] = 0; out[21] = 0;
  out[22] = 64;
  out[23] = proto;
  out[24] = 0; out[25] = 0;
  src.copy(out, 26, 0, 4);
  dst.copy(out, 30, 0, 4);
  const ipSum = foldChecksum(sumRange(out, ETH_HEADER, ETH_HEADER + IP_HEADER, 0));
  out[24] = ipSum >> 8;
  out[25] = ipSum & 0xff;
  payload.copy(out, ETH_HEADER + IP_HEADER);
  return out;
}

export function udpPayload({ src, dst, srcPort, dstPort, data }) {
  const segment = Buffer.allocUnsafe(UDP_HEADER + data.length);
  segment[0] = srcPort >> 8; segment[1] = srcPort & 0xff;
  segment[2] = dstPort >> 8; segment[3] = dstPort & 0xff;
  const len = segment.length;
  segment[4] = len >> 8; segment[5] = len & 0xff;
  segment[6] = 0; segment[7] = 0;
  data.copy(segment, UDP_HEADER);
  const sum = transportChecksum(src, dst, PROTO.UDP, segment);
  segment[6] = sum >> 8; segment[7] = sum & 0xff;
  return segment;
}

/* window 是本端通告的接收窗口（缺省 8192，虚拟主机一直用这个值）；mss 给出时在头里带 MSS 选项（kind 2，长度 4，RFC 9293 §3.2；只在 SYN 上有意义） */
export function tcpPayload({ src, dst, srcPort, dstPort, seq, ack, flags, data = EMPTY_BUF, window = 8192, mss = null }) {
  const header = TCP_HEADER + (mss === null ? 0 : 4);
  const segment = Buffer.allocUnsafe(header + data.length);
  segment[0] = srcPort >> 8; segment[1] = srcPort & 0xff;
  segment[2] = dstPort >> 8; segment[3] = dstPort & 0xff;
  segment.writeUInt32BE(seq >>> 0, 4); segment.writeUInt32BE(ack >>> 0, 8);
  segment[12] = (header / 4) << 4; segment[13] = flags;
  segment[14] = window >> 8; segment[15] = window & 0xff;
  segment[16] = 0; segment[17] = 0; segment[18] = 0; segment[19] = 0;
  if (mss !== null) { segment[20] = 2; segment[21] = 4; segment[22] = mss >> 8; segment[23] = mss & 0xff; }
  if (data.length) data.copy(segment, header);
  const sum = transportChecksum(src, dst, PROTO.TCP, segment);
  segment[16] = sum >> 8; segment[17] = sum & 0xff;
  return segment;
}

/* ARP 请求 / 应答（RFC 826，以太网 + IPv4）：op 1 请求（目标 MAC 全 0、以太网广播），op 2 应答（发给 targetMac）；发送方地址与目标地址相同的请求是免费 ARP 宣告（RFC 5227 §3） */
export function arpFrame({ op, senderMac, senderIp, targetMac = ZERO_MAC, targetIp }) {
  const out = Buffer.allocUnsafe(42);
  (op === 1 ? BCAST_MAC : targetMac).copy(out, 0, 0, 6); senderMac.copy(out, 6, 0, 6);
  out[12] = ETH.ARP >> 8; out[13] = ETH.ARP & 0xff;
  out[14] = 0; out[15] = 1; out[16] = ETH.IP >> 8; out[17] = ETH.IP & 0xff;
  out[18] = 6; out[19] = 4; out[20] = op >> 8; out[21] = op & 0xff;
  senderMac.copy(out, 22, 0, 6); senderIp.copy(out, 28, 0, 4); targetMac.copy(out, 32, 0, 6); targetIp.copy(out, 38, 0, 4);
  return out;
}
/* parseFrame 只取 ARP 的 op 与两个 IP；站点回应答时还要发送方 MAC */
export const arpSenderMac = (frame) => frame.subarray(22, 28);

/* ICMP 回显请求（RFC 792 type 8）：标识、序号与数据由调用方给出 */
export function icmpEchoRequest({ id, seq, data = EMPTY_BUF }) {
  const out = Buffer.allocUnsafe(8 + data.length);
  out[0] = 8; out[1] = 0; out[2] = 0; out[3] = 0;
  out[4] = id >> 8; out[5] = id & 0xff; out[6] = seq >> 8; out[7] = seq & 0xff;
  if (data.length) data.copy(out, 8);
  const sum = checksum(out);
  out[2] = sum >> 8; out[3] = sum & 0xff;
  return out;
}

export function icmpEchoReply(payload) {
  const out = Buffer.from(payload);
  out[0] = 0; out.writeUInt16BE(0, 2);
  out.writeUInt16BE(checksum(out), 2);
  return out;
}

function dnsName(query) {
  let out = '';
  for (let at = 12; query[at];) {
    const len = query[at];
    if (out) out += '.';
    out += query.toString('utf8', at + 1, at + 1 + len);
    at += len + 1;
  }
  return out;
}

/* 标准递归查询（RFC 1035 §4.1：头 12 字节，RD = 1，一个问题，QTYPE A、QCLASS IN） */
export function dnsQuery(id, name) {
  let qlen = 0;
  let pos = 0;
  while (pos < name.length) {
    let dot = name.indexOf('.', pos);
    if (dot < 0) dot = name.length;
    if (dot > pos) qlen += 1 + Buffer.byteLength(name.slice(pos, dot), 'utf8');
    pos = dot + 1;
  }
  const out = Buffer.alloc(12 + qlen + 5);
  out[0] = id >> 8; out[1] = id & 0xff; out[2] = 0x01; out[5] = 1;
  let w = 12;
  pos = 0;
  while (pos < name.length) {
    let dot = name.indexOf('.', pos);
    if (dot < 0) dot = name.length;
    if (dot > pos) {
      const seg = name.slice(pos, dot);
      const blen = Buffer.byteLength(seg, 'utf8');
      out[w++] = blen;
      out.write(seg, w, blen, 'utf8');
      w += blen;
    }
    pos = dot + 1;
  }
  out[w++] = 0; out[w++] = 0; out[w++] = 1; out[w++] = 0; out[w] = 1;
  return out;
}

/* 应答 → {id, rcode, address}：address 是答案段里第一条 A 记录（IN）的地址，没有为 null；名字按 §4.1.4 压缩指针跳过 */
export function dnsReply(reply) {
  if (reply.length < 12) return null;
  const skipName = (at) => { while (at < reply.length) { const n = reply[at]; if (n === 0) return at + 1; if ((n & 0xc0) === 0xc0) return at + 2; at += n + 1; } return reply.length; };
  const id = reply.readUInt16BE(0); const rcode = reply[3] & 0x0f;
  let at = 12;
  for (let q = 0; q < reply.readUInt16BE(4); q++) at = skipName(at) + 4;
  for (let a = 0; a < reply.readUInt16BE(6) && at + 10 <= reply.length; a++) {
    at = skipName(at);
    const type = reply.readUInt16BE(at); const klass = reply.readUInt16BE(at + 2); const len = reply.readUInt16BE(at + 8); at += 10;
    if (type === 1 && klass === 1 && len === 4 && at + 4 <= reply.length) return { id, rcode, address: ipText(reply.subarray(at, at + 4)) };
    at += len;
  }
  return { id, rcode, address: null };
}

/* 只回 A 记录：lookup(name) 给出地址就作答，没有就 NXDOMAIN；响应直接复用问题段 */
export function dnsAnswer(query, lookup) {
  const name = dnsName(query); const address = lookup(name);
  let end = 12;
  while (query[end]) end += query[end] + 1;
  const qEnd = end + 5;
  const qLen = qEnd - 12;
  const reply = Buffer.alloc(12 + qLen + (address ? 16 : 0));
  reply[0] = query[0]; reply[1] = query[1];
  reply[2] = 0x81; reply[3] = address ? 0x80 : 0x83;
  reply[5] = 1; reply[7] = address ? 1 : 0;
  query.copy(reply, 12, 12, qEnd);
  if (!address) return { name, answer: null, reply };
  let w = 12 + qLen;
  reply[w++] = 0xc0; reply[w++] = 0x0c;
  reply[w++] = 0; reply[w++] = 1;
  reply[w++] = 0; reply[w++] = 1;
  reply[w++] = 0; reply[w++] = 0; reply[w++] = 0; reply[w++] = 60;
  reply[w++] = 0; reply[w++] = 4;
  let val = 0;
  for (let i = 0; i < address.length; i++) {
    const c = address.charCodeAt(i);
    if (c === 46 /* '.' */) { reply[w++] = val; val = 0; }
    else val = val * 10 + (c - 48);
  }
  reply[w] = val;
  return { name, answer: address, reply };
}



/* ------------------------------------------------------------------ *
 *  NTP（RFC 5905）：48 字节头；时间戳 = 1900-01-01 起的秒（32 位）+ 2^-32 秒的小数（32 位）
 * ------------------------------------------------------------------ */
const NTP_HEADER = 48;
const NTP_EPOCH_OFFSET_S = 2208988800n; // 1900-01-01 → 1970-01-01
export const NTP_MODE = { CLIENT: 3, SERVER: 4 };

/** Unix 微秒 → 8 字节 NTP 时间戳；整数运算，同一输入永远同一字节。 */
export function ntpTimestamp(utcUs) {
  const us = BigInt(Math.round(utcUs));
  const out = Buffer.alloc(8);
  out.writeUInt32BE(Number((us / 1_000_000n + NTP_EPOCH_OFFSET_S) & 0xffffffffn), 0);
  out.writeUInt32BE(Number(((us % 1_000_000n) << 32n) / 1_000_000n), 4);
  return out;
}

export const parseNtp = (data) => (data.length >= NTP_HEADER ? { version: (data[0] >> 3) & 7, mode: data[0] & 7, poll: data[2], transmit: data.subarray(40, 48) } : null);

/**
 * 客户端模式请求 → 服务器模式应答（RFC 5905 §7.3）：版本号照抄请求，层级 1（主参考源，refid 4 字节 ASCII "SIM"），
 * origin = 请求的 transmit（客户端据此认出是自己那一问），reference = receive = transmit = utcUs（应答在同一仿真时刻发出）。
 * 不是客户端模式的报文返回 null（不作答）。
 */
export function ntpReply(request, utcUs) {
  const q = parseNtp(request);
  if (!q || q.mode !== NTP_MODE.CLIENT) return null;
  const out = Buffer.alloc(NTP_HEADER);
  const now = ntpTimestamp(utcUs);
  out[0] = (q.version << 3) | NTP_MODE.SERVER; out[1] = 1; out[2] = q.poll; out.writeInt8(-20, 3); // 精度 2^-20 s ≈ 1 µs
  out.write('SIM', 12, 'latin1');
  now.copy(out, 16); q.transmit.copy(out, 24); now.copy(out, 32); now.copy(out, 40);
  return out;
}

/* ------------------------------------------------------------------ *
 *  TLS：只认出 ClientHello 并取 SNI，不做任何 TLS 应答
 * ------------------------------------------------------------------ */
const TLS_HANDSHAKE = 0x16;
const CLIENT_HELLO = 1;
const SNI_EXTENSION = 0;

/**
 * 字节流开头不是 TLS 握手记录里的 ClientHello 时返回 null；记录还没收全时 {complete: false}；
 * 收全后 {complete: true, sni}（server_name 扩展里的主机名，没带时为 null）。
 * 判定只看已经到达的字节：记录类型（第 1 字节）、主版本 3（第 2 字节）、握手类型（第 6 字节）。不足 6 字节而已到的字节都相符时仍可能是 ClientHello，返回 {complete: false}。
 */
export function tlsClientHello(bytes) {
  if (bytes[0] !== TLS_HANDSHAKE || (bytes.length > 1 && bytes[1] !== 3) || (bytes.length > 5 && bytes[5] !== CLIENT_HELLO)) return null;
  if (bytes.length < 6) return { complete: false };
  const end = 5 + bytes.readUInt16BE(3);
  if (bytes.length < end) return { complete: false };
  let at = 5 + 4 + 2 + 32; // 记录头 5、握手头 4、版本 2、random 32
  const skip = (lenBytes) => { if (at + lenBytes > end) return false; at += lenBytes + bytes.readUIntBE(at, lenBytes); return at <= end; };
  if (!skip(1) || !skip(2) || !skip(1) || at + 2 > end) return { complete: true, sni: null }; // session id、cipher suites、compression methods
  const extEnd = Math.min(end, at + 2 + bytes.readUInt16BE(at)); at += 2;
  while (at + 4 <= extEnd) {
    const type = bytes.readUInt16BE(at); const len = bytes.readUInt16BE(at + 2); at += 4;
    /* server_name_list：列表长度 2、名字类型 1（0 = host_name）、名字长度 2、名字 */
    if (type === SNI_EXTENSION && at + 5 <= extEnd && bytes[at + 2] === 0) return { complete: true, sni: bytes.toString('latin1', at + 5, Math.min(extEnd, at + 5 + bytes.readUInt16BE(at + 3))) };
    at += len;
  }
  return { complete: true, sni: null };
}

/* ------------------------------------------------------------------ *
 *  客户端先说话的协议：从连接上的首段字节认出固件在说什么
 * ------------------------------------------------------------------ */
/* RFC 9110 §5.6.2 的 tchar（token 字符） */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SP = 0x20;

/**
 * 字节流开头与 HTTP/1.1 请求行（RFC 9112 §3：method SP request-target SP HTTP-version）相符：method 是 token、后接空格；
 * 空格还没到时已到的字节全是 tchar 也算相符（请求行可能被分段）。
 */
/* HTTP 请求头里要求的协议升级（RFC 9110 §7.8 Upgrade 头，取第一个协议名、小写；没有为 null）：只看已收齐的请求头 */
export function httpUpgrade(head) {
  const text = head.toString('latin1');
  const end = text.indexOf('\r\n\r\n');
  const m = /\r\nupgrade:[ \t]*([^\r\n,/ \t]+)/i.exec(end < 0 ? text : text.slice(0, end + 2));
  return m ? m[1].toLowerCase() : null;
}

export function httpRequestStart(bytes) {
  const space = bytes.indexOf(SP);
  return TOKEN.test(bytes.toString('latin1', 0, space < 0 ? bytes.length : space));
}

const MQTT_CONNECT = 0x10; // 控制报文类型 1（CONNECT），低 4 位标志必须为 0
const MQTT_LENGTH_BYTES = 4; // 剩余长度变长编码最多 4 字节
/* 协议名 → 合法的协议级别：MQTT 3.1.1（§3.1.2.1–2，级别 4）与 MQTT 5.0（级别 5）用 "MQTT"；MQTT 3.1 用 "MQIsdp"（级别 3） */
const MQTT_LEVELS = { MQTT: [4, 5], MQIsdp: [3] };

/* MQTT CONNECT：固定头首字节 0x10、剩余长度（1–4 字节，最高位是续位）、可变头开头的协议名（2 字节长度 + 名字）与协议级别都对上才算 */
export function mqttConnect(bytes) {
  let at = 1;
  while (at < bytes.length && at <= MQTT_LENGTH_BYTES && bytes[at] & 0x80) at++;
  if (bytes[0] !== MQTT_CONNECT || at > MQTT_LENGTH_BYTES || at + 3 > bytes.length) return false;
  const nameAt = at + 3; const nameEnd = nameAt + bytes.readUInt16BE(at + 1);
  if (nameEnd >= bytes.length) return false;
  const name = bytes.toString('latin1', nameAt, nameEnd);
  return Object.hasOwn(MQTT_LEVELS, name) && MQTT_LEVELS[name].includes(bytes[nameEnd]);
}

/* 能从首段字节确定认出的协议；认不出返回 null，不猜 */
const RECOGNIZERS = [['mqtt', mqttConnect]];
export const clientProtocol = (bytes) => RECOGNIZERS.find(([, is]) => is(bytes))?.[0] ?? null;
