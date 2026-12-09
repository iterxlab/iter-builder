/**
 * [INPUT]: 依赖 ../define 的 any、flag、inputs、observe，./packets 的报文编解码（以太网/ARP/IPv4/ICMP/UDP/TCP/DNS/NTP/TLS/HTTP/MQTT 识别），
 *          ./http-host 的 HTTP 主机路由与分帧，./mqtt-broker 的虚拟 broker 状态机，./dhcp 的 DHCP 客户端报文解析与常量，
 *          ./lan-client 的主动 HTTP 客户端，./tcp-sender 的 TCP 发送半边，./wifi 的 NTP_DEFAULTS、LAN_CLIENT_ADDRESS、MQTT_TOPIC_ABSENT。
 * [OUTPUT]: 对外提供 createEthernetLan({io, toDevice, getLink})（复用虚拟局域网对端原语：ARP、DHCP 服务器、ICMP、DNS、NTP、UDP 回显、TCP 回显、HTTP 主机、MQTT broker、TLS 识别拒绝、主动 HTTP 客户端 request）、
 *           ETHERNET_HOST_MAC、DHCP_DEFAULTS、ETHERNET_LAN_PARAMS、ETHERNET_LAN_SET_PARAMS、ETHERNET_LAN_ACTIONS、ETHERNET_LAN_VALIDATE、ETHERNET_LAN_OBSERVATIONS、checkEthernetLanParams。
 * [POS]: sim/devices/net 的有线以太网虚拟局域网对端层；w5500 与 enc28j60 共用，避免重复实现虚拟主机、broker、DHCP、DNS、NTP 与 lan-client 逻辑。
 *        所有帧收发经非重入批处理队列（batch/enqueue）按顺序投递，防止 tcp-sender 在推进序号前重入，同时使离线同步 SPI 测试与真实仿真均确定完成。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { any, flag, inputs, observe } from '../define.mjs';
import { DHCP, DHCP_CLIENT_PORT, DHCP_SERVER_PORT, DHCP_TYPE_NAME, parseDhcp } from './dhcp.mjs';
import { createHttpRequestBody, httpRequestHead, httpResponse, httpRoutesProblem } from './http-host.mjs';
import { createLanClient, requestProblem } from './lan-client.mjs';
import { createBroker, mqttDisconnectProblem, mqttParam, mqttProblem, mqttPublishProblem } from './mqtt-broker.mjs';
import {
  arpFrame, arpReply, arpSenderMac, clientProtocol, dnsAnswer, ETH, httpRequestStart, httpUpgrade, icmpEchoReply,
  ipBytes, ipText, ipv4Frame, mssOption, ntpReply, parseFrame, parseNtp, parseTcp, parseUdp, PROTO, TCP_FLAG,
  tcpPayload, tlsClientHello, udpPayload,
} from './packets.mjs';
import { createTcpSender } from './tcp-sender.mjs';
import { LAN_CLIENT_ADDRESS, MQTT_TOPIC_ABSENT, NTP_DEFAULTS } from './wifi.mjs';

export const ETHERNET_HOST_MAC = Buffer.from([0x02, 0x69, 0x74, 0x65, 0x72, 0x65]);
export const DHCP_DEFAULTS = Object.freeze({
  ip: '192.168.1.100',
  netmask: '255.255.255.0',
  gateway: '192.168.1.1',
  dns: '192.168.1.1',
  leaseSeconds: 86400,
});

const BROADCAST_MAC = Buffer.alloc(6, 0xff);
const ALL_IP = ipBytes('255.255.255.255');
const DNS_PORT = 53;
const NTP_PORT = 123;
const MQTT_TLS_PORT = 8883;
const DEFAULT_MSS = 536;
const STREAM_ISS = 1000;
const CONTINUE = Buffer.from('HTTP/1.1 100 Continue\r\n\r\n');
const UNANSWERED_HEAD_BYTES = 32;
const DHCP_MAGIC = 0x63825363;
const DHCP_MIN_BOOTP = 300;
const ARP_RETRY_US = 1_000_000;
const ARP_TRIES = 3;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

const HEX_LOWER = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const macText = (b) => `${HEX_LOWER[b[0]]}:${HEX_LOWER[b[1]]}:${HEX_LOWER[b[2]]}:${HEX_LOWER[b[3]]}:${HEX_LOWER[b[4]]}:${HEX_LOWER[b[5]]}`;
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isPortList = (v) => Array.isArray(v) && v.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535);

/* 与 wifi-ap 同一口径的 NTP 参数规格 */
const ntpParam = {
  default: { ...NTP_DEFAULTS, hosts: [...NTP_DEFAULTS.hosts] },
  required: false,
  parse: (raw) => {
    if (raw === false) return false;
    if (!isPlainObject(raw)) return { invalid: true };
    const merged = { ...NTP_DEFAULTS, hosts: [...NTP_DEFAULTS.hosts], ...raw };
    const ms = typeof merged.time === 'number' ? merged.time : Date.parse(merged.time);
    return { ...merged, time: Number.isFinite(ms) && ms >= 0 ? new Date(ms).toISOString() : null };
  },
  check: (v) => v === false || (!v.invalid && v.time !== null && IPV4.test(v.address)
    && Array.isArray(v.hosts) && v.hosts.every((h) => typeof h === 'string' && h.length > 0)
    && Object.keys(v).every((k) => ['time', 'address', 'hosts'].includes(k))),
  hint: 'false, or {time?: ISO-8601 or Unix ms (UTC at simulated t=0), address?: IPv4, hosts?: ["name", "*.suffix"]}',
};

/* 虚拟局域网 DHCP 服务器配置：false 关掉，true 或对象启用 */
const dhcpParam = {
  default: { ...DHCP_DEFAULTS },
  required: false,
  parse: (raw) => {
    if (raw === false) return false;
    const given = raw === true ? {} : raw;
    if (!isPlainObject(given)) return { invalid: true };
    return { ...DHCP_DEFAULTS, ...given };
  },
  check: (v) => v === false || (!v.invalid
    && Object.keys(v).every((k) => ['ip', 'netmask', 'gateway', 'dns', 'leaseSeconds'].includes(k))
    && IPV4.test(v.ip) && IPV4.test(v.netmask) && IPV4.test(v.gateway) && IPV4.test(v.dns)
    && Number.isInteger(v.leaseSeconds) && v.leaseSeconds >= 1 && v.leaseSeconds <= 0xffffffff),
  hint: 'false, true, or {ip?: IPv4, netmask?: IPv4, gateway?: IPv4, dns?: IPv4, leaseSeconds?: positive integer}',
};

export const ETHERNET_LAN_PARAMS = {
  link: flag(true),
  dns: any({}),
  http: { ...any({}), hint: 'map of "/path" or "METHOD /path" to a text body or {status?, headers?, body?, captureBody?}' },
  udpEcho: any([]),
  tcpEcho: any([]),
  ntp: ntpParam,
  dhcp: dhcpParam,
  mqtt: mqttParam,
  clientAddress: {
    default: LAN_CLIENT_ADDRESS, required: false, parse: String, check: (v) => IPV4.test(v),
    hint: 'IPv4 address of the LAN computer that sends "request" actions',
  },
};

export const ETHERNET_LAN_SET_PARAMS = inputs({ link: ETHERNET_LAN_PARAMS.link }, {
  link: [null, 'Ethernet PHY link state (cable connected).'],
});

export const ETHERNET_LAN_ACTIONS = ['set', 'request', 'mqtt-publish', 'mqtt-disconnect'];

export const ETHERNET_LAN_VALIDATE = {
  request: requestProblem,
  'mqtt-publish': mqttPublishProblem,
  'mqtt-disconnect': mqttDisconnectProblem,
};

export const ETHERNET_LAN_OBSERVATIONS = observe({
  boolean: 'link',
  string: 'mqtt.address mqtt.auth',
  object: 'station frames ntp dhcpConfig mqtt mqtt.topics mqtt.retained mqtt.dropped',
  number: 'frames.fromDevice frames.toDevice arp icmp tcpConnections mqtt.port',
  array: 'dns http udp ntpRequests dhcp tls connections requests mqtt.clients mqtt.subscriptions mqtt.published mqtt.delivered mqtt.connects mqtt.violations',
}).map((o) => (o.path === 'mqtt.topics' ? { ...o, absent: MQTT_TOPIC_ABSENT } : o.path === 'mqtt.retained' ? { ...o, absent: null } : o));

export function checkEthernetLanParams({ dns, http, udpEcho, tcpEcho, mqtt }) {
  if (!isPlainObject(dns)) return 'dns: must be a map of hostnames to IPv4 addresses';
  for (const [name, addr] of Object.entries(dns)) {
    if (!name || typeof addr !== 'string' || !IPV4.test(addr)) return `dns: invalid entry ${JSON.stringify(name)} -> ${JSON.stringify(addr)}`;
  }
  if (!isPortList(udpEcho)) return 'udpEcho: must be an array of UDP port numbers 1..65535';
  if (!isPortList(tcpEcho)) return 'tcpEcho: must be an array of TCP port numbers 1..65535';
  const httpErr = httpRoutesProblem(http);
  if (httpErr) return `http: ${httpErr}`;
  const mqttErr = mqtt ? mqttProblem(mqtt) : null;
  if (mqttErr) return `mqtt: ${mqttErr}`;
  return null;
}

/* 域名表：精确匹配优先，其次 "*.suffix" */
function nameTable(entries) {
  const exact = new Map(); const wild = [];
  for (const [name, address] of entries) {
    if (name.startsWith('*.')) wild.push([name.slice(1).toLowerCase(), address]);
    else exact.set(name.toLowerCase(), address);
  }
  return (name) => {
    const key = name.toLowerCase();
    if (exact.has(key)) return exact.get(key);
    return wild.find(([suffix]) => key.endsWith(suffix) && key.length > suffix.length)?.[1];
  };
}

/* RFC 2131 / 2132 DHCP 服务器应答（BOOTREPLY）：OFFER / ACK */
function dhcpServerReply(type, requestData, cfg) {
  const head = Buffer.alloc(240);
  head[0] = 2; head[1] = 1; head[2] = 6; // BOOTREPLY, Ethernet, HLEN=6
  requestData.copy(head, 4, 4, 8);       // XID
  requestData.copy(head, 10, 10, 12);    // FLAGS
  ipBytes(cfg.ip).copy(head, 16);        // YIADDR
  ipBytes(cfg.gateway).copy(head, 20);   // SIADDR
  requestData.copy(head, 28, 28, 34);    // CHADDR
  head.writeUInt32BE(DHCP_MAGIC, 236);
  const lease = Buffer.alloc(4);
  lease.writeUInt32BE(cfg.leaseSeconds >>> 0, 0);
  const opts = Buffer.from([
    53, 1, type,
    54, 4, ...ipBytes(cfg.gateway),
    51, 4, ...lease,
    1, 4, ...ipBytes(cfg.netmask),
    3, 4, ...ipBytes(cfg.gateway),
    6, 4, ...ipBytes(cfg.dns),
    255,
  ]);
  const full = Buffer.concat([head, opts]);
  if (full.length >= DHCP_MIN_BOOTP) return full;
  return Buffer.concat([full, Buffer.alloc(DHCP_MIN_BOOTP - full.length)]);
}

/**
 * 构建虚拟有线以太网局域网对端。
 * @param {{ io: object, toDevice: (frame: Buffer) => void, getLink: () => boolean }} opts
 */
export function createEthernetLan({ io, toDevice, getLink }) {
  const { dns, http, udpEcho, tcpEcho, ntp, dhcp, mqtt, clientAddress } = io.params;
  const hasHttp = Object.keys(http).length > 0;
  const declared = nameTable(Object.entries(dns));
  const brokerNames = mqtt ? nameTable(mqtt.hosts.map((h) => [h, mqtt.address])) : () => undefined;
  const timeNames = ntp ? nameTable(ntp.hosts.map((h) => [h, ntp.address])) : () => undefined;
  const lookup = (name) => declared(name) ?? brokerNames(name) ?? timeNames(name);
  const epochUs = ntp ? Date.parse(ntp.time) * 1000 : 0;

  const log = { dns: [], http: [], udp: [], ntp: [], dhcp: [], tls: [], connections: [] };
  const streams = new Map();
  const resolvedAs = new Map();
  const arpCache = new Map();
  const arpWaits = new Map();
  let station = null;
  let lastSeenIp = -1;
  let lastSeenMac = null;
  let framesFromDevice = 0;
  let framesToDevice = 0;
  let arp = 0;
  let icmp = 0;
  let tcp = 0;

  /* 非重入帧投递队列：tcp-sender 先发出再推进 nxt，同步回环必须排在当前调用栈之后 */
  const queue = [];
  let qHead = 0;
  let draining = false;
  function drain() {
    while (qHead < queue.length) {
      const fn = queue[qHead];
      queue[qHead++] = undefined;
      fn();
    }
    queue.length = 0;
    qHead = 0;
  }
  function batch(fn) {
    if (draining) { fn(); return; }
    draining = true;
    try {
      fn();
      drain();
    } finally {
      draining = false;
    }
  }
  function enqueue(fn) {
    queue.push(fn);
    if (!draining) batch(() => {});
  }
  const after = (us, fn) => io.after(us, () => batch(fn));
  const us = () => Math.round(io.nowUs());

  const deliverToDevice = (frame) => {
    if (!getLink()) return;
    framesToDevice++;
    const copy = Buffer.from(frame);
    enqueue(() => { if (getLink()) toDevice(copy); });
  };
  const ipTo = (rx, proto, payload) => deliverToDevice(ipv4Frame({
    dstMac: rx.srcMac, srcMac: ETHERNET_HOST_MAC, src: rx.ip.dst, dst: rx.ip.src, proto, payload,
  }));
  const record = (kind, entry) => { log[kind].push(entry); io.emit(kind, { ...entry }); return entry; };
  const target = (ip, port) => ({ to: `${ip}:${port}`, ...(resolvedAs.has(ip) ? { name: resolvedAs.get(ip) } : {}) });

  const seen = (mac, ip) => {
    if (!ip || ip === '0.0.0.0' || ip === '255.255.255.255') return;
    const macStr = typeof mac === 'string' ? mac.toLowerCase() : macText(mac);
    if (macStr === '00:00:00:00:00:00' || macStr === 'ff:ff:ff:ff:ff:ff') return;
    arpCache.set(ip, macStr);
    if (station?.ip === ip && station?.mac === macStr) return;
    lastSeenIp = -1;
    station = { mac: macStr, ip };
    io.emit('station', { ...station });
  };
  const seenIpFrame = (macBuf, ipBuf) => {
    const ip32 = ((ipBuf[0] << 24) | (ipBuf[1] << 16) | (ipBuf[2] << 8) | ipBuf[3]) >>> 0;
    if (ip32 === 0 || ip32 === 0xffffffff) return;
    if (ip32 === lastSeenIp && lastSeenMac !== null
      && macBuf[0] === lastSeenMac[0] && macBuf[1] === lastSeenMac[1] && macBuf[2] === lastSeenMac[2]
      && macBuf[3] === lastSeenMac[3] && macBuf[4] === lastSeenMac[4] && macBuf[5] === lastSeenMac[5]) return;
    const b0 = macBuf[0]; const b1 = macBuf[1]; const b2 = macBuf[2]; const b3 = macBuf[3]; const b4 = macBuf[4]; const b5 = macBuf[5];
    if ((b0 | b1 | b2 | b3 | b4 | b5) === 0 || (b0 & b1 & b2 & b3 & b4 & b5) === 0xff) return;
    seen(macBuf, ipText(ipBuf));
    lastSeenIp = ip32;
    if (lastSeenMac === null) lastSeenMac = Buffer.allocUnsafe(6);
    lastSeenMac[0] = b0; lastSeenMac[1] = b1; lastSeenMac[2] = b2; lastSeenMac[3] = b3; lastSeenMac[4] = b4; lastSeenMac[5] = b5;
  };

  /* 主动 ARP 解析（给 lan-client 在静态 IP 尚未主动发包时寻址） */
  const resolveMac = (ip, cb) => {
    if (arpCache.has(ip)) { cb(arpCache.get(ip)); return; }
    const waiting = arpWaits.get(ip);
    if (waiting) { waiting.push(cb); return; }
    arpWaits.set(ip, [cb]);
    let tries = 0;
    const ask = () => {
      if (!arpWaits.has(ip) || !getLink()) return;
      if (tries++ >= ARP_TRIES) { arpWaits.delete(ip); return; }
      deliverToDevice(arpFrame({ op: 1, senderMac: ETHERNET_HOST_MAC, senderIp: ipBytes(clientAddress), targetIp: ipBytes(ip) }));
      after(ARP_RETRY_US, ask);
    };
    ask();
  };

  /* ---------------- 虚拟主机被动打开 TCP（HTTP / MQTT / TCP-Echo / TLS 拒绝） ---------------- */
  const segmentOut = (s, flags, data, seq = s.tx ? s.tx.nxt() : STREAM_ISS) => {
    ipTo(s.addr, PROTO.TCP, tcpPayload({
      src: s.addr.ip.dst, dst: s.addr.ip.src, srcPort: s.port, dstPort: s.peerPort, seq, ack: s.rcvNxt, flags, data,
    }));
    s.acked = true;
  };
  const linkOf = (s) => ({
    write: (bytes) => { if (!s.closing && s.tx) s.tx.write(bytes); },
    close: () => { s.closing = true; s.tx?.close(); },
    reset: () => reset(s),
  });
  const drop = (s) => { s.tx?.stop(); streams.delete(s.key); s.app?.closed(); };
  const reset = (s) => { segmentOut(s, TCP_FLAG.RST | TCP_FLAG.ACK); drop(s); };

  const openStream = (rx, seg, key, kind) => {
    const addr = { srcMac: Buffer.from(rx.srcMac), ip: { src: Buffer.from(rx.ip.src), dst: Buffer.from(rx.ip.dst) } };
    const s = {
      key, addr, kind, attempt: record('connections', { ...target(ipText(rx.ip.dst), seg.dstPort), outcome: 'open' }),
      port: seg.dstPort, peerPort: seg.srcPort, state: 'syn-received', rcvNxt: (seg.seq + 1) >>> 0,
      mss: mssOption(rx.ip.payload) ?? DEFAULT_MSS, tx: null, first: Buffer.alloc(0),
      closing: false, peerFin: false, app: null, request: null, readBody: null, acked: false,
    };
    streams.set(key, s);
    tcp++;
    segmentOut(s, TCP_FLAG.SYN | TCP_FLAG.ACK);
  };

  const respond = (s, result) => {
    const res = httpResponse(http, s.request, result);
    s.attempt.outcome = 'http';
    record('http', { host: ipText(s.addr.ip.dst), ...res.entry });
    s.readBody = null;
    s.app = { data: () => {}, closed: () => {} };
    const link = linkOf(s);
    link.write(res.bytes);
    link.close();
  };

  const onHttpBody = (s, data) => {
    const result = s.readBody(data);
    if (result) respond(s, result);
    return result !== null;
  };

  const onData = (s, data) => {
    if (s.app) { s.app.data(data); return; }
    if (s.readBody) { onHttpBody(s, data); return; }
    if (s.kind === 'tcp-echo') {
      s.attempt.outcome = 'tcp-echo';
      s.app = { data: (chunk) => linkOf(s).write(chunk), closed: () => {} };
      s.app.data(data);
      return;
    }
    s.first = s.first.length ? Buffer.concat([s.first, data]) : data;
    const hello = tlsClientHello(s.first);
    if (hello) {
      if (!hello.complete) return;
      s.attempt.outcome = 'tls-refused';
      record('tls', { ...target(ipText(s.addr.ip.dst), s.port), sni: hello.sni, answered: false });
      reset(s);
      return;
    }
    if (s.kind === 'mqtt') {
      s.attempt.outcome = 'mqtt';
      s.app = broker.accept(linkOf(s));
      s.app.data(s.first);
      s.first = Buffer.alloc(0);
      return;
    }
    if (s.kind === 'tls-only' || !httpRequestStart(s.first)) {
      Object.assign(s.attempt, {
        outcome: 'unanswered', protocol: clientProtocol(s.first), bytes: s.first.length,
        head: s.first.subarray(0, UNANSWERED_HEAD_BYTES).toString('base64'),
      });
      reset(s);
      return;
    }
    const request = httpRequestHead(s.first);
    if (!request) return;
    const upgrade = !request.status && httpUpgrade(s.first);
    if (upgrade) {
      Object.assign(s.attempt, {
        outcome: 'unanswered', protocol: upgrade, bytes: s.first.length,
        head: s.first.subarray(0, UNANSWERED_HEAD_BYTES).toString('base64'),
      });
      reset(s);
      return;
    }
    s.request = request;
    s.readBody = createHttpRequestBody(request);
    const bodyStart = s.first.subarray(request.bodyAt);
    s.first = Buffer.alloc(0);
    if (!onHttpBody(s, bodyStart) && request.continue) linkOf(s).write(CONTINUE);
  };

  const onStream = (s, seg, tcpBytes) => {
    if (seg.flags & TCP_FLAG.RST) { drop(s); return; }
    if (seg.flags & TCP_FLAG.ACK) {
      if (s.state === 'syn-received' && seg.ack === ((STREAM_ISS + 1) >>> 0)) {
        s.state = 'established';
        s.tx = createTcpSender({
          start: seg.ack, wnd: tcpBytes.readUInt16BE(14), mss: s.mss, after,
          transmit: (flags, seq, data) => { if (streams.get(s.key) === s) segmentOut(s, flags, data, seq); },
        });
      }
      s.tx?.onAck(seg.ack, tcpBytes.readUInt16BE(14));
    }
    if (s.state !== 'established') return;
    s.acked = false;
    if (seg.data.length && seg.seq === s.rcvNxt && !s.peerFin) {
      s.rcvNxt = (s.rcvNxt + seg.data.length) >>> 0;
      onData(s, seg.data);
    }
    if (!streams.has(s.key)) return;
    const fin = Boolean(seg.flags & TCP_FLAG.FIN) && ((seg.seq + seg.data.length) >>> 0) === s.rcvNxt && !s.peerFin;
    if (fin) { s.peerFin = true; s.rcvNxt = (s.rcvNxt + 1) >>> 0; }
    s.tx.pump();
    if (!s.acked && (seg.data.length || fin)) segmentOut(s, TCP_FLAG.ACK);
    if (fin) {
      if (s.request && !s.app) respond(s, { status: 400 });
      s.app?.closed(); s.closing = true; s.tx.close();
    }
    if (s.peerFin && s.tx.done()) { s.tx.stop(); streams.delete(s.key); }
  };

  let clientSent = false;
  const onTcp = (rx, seg) => {
    clientSent = false;
    if (client.onSegment(rx, seg, rx.ip.payload)) {
      /* lan-client 在按 Content-Length 收齐并收到自己 FIN 的 ACK 后已进入 closed，仍需对服务端随后的 FIN 回最终 ACK（RFC 9293 TIME-WAIT） */
      if (!clientSent && (seg.flags & TCP_FLAG.FIN) && !(seg.flags & TCP_FLAG.RST)) {
        ipTo(rx, PROTO.TCP, tcpPayload({
          src: rx.ip.dst, dst: rx.ip.src, srcPort: seg.dstPort, dstPort: seg.srcPort,
          seq: seg.ack, ack: (seg.seq + seg.data.length + 1) >>> 0, flags: TCP_FLAG.ACK,
        }));
      }
      return;
    }
    const key = `${ipText(rx.ip.dst)}:${seg.dstPort}:${seg.srcPort}`;
    const stream = streams.get(key);
    if (stream && !(seg.flags & TCP_FLAG.SYN)) { onStream(stream, seg, rx.ip.payload); return; }
    if (!(seg.flags & TCP_FLAG.SYN)) return;
    const kind = mqtt && seg.dstPort === mqtt.port ? 'mqtt'
      : tcpEcho.includes(seg.dstPort) ? 'tcp-echo'
        : hasHttp ? 'http'
          : mqtt && seg.dstPort === MQTT_TLS_PORT ? 'tls-only' : null;
    if (kind) { openStream(rx, seg, key, kind); return; }
    record('connections', { ...target(ipText(rx.ip.dst), seg.dstPort), outcome: 'refused' });
    ipTo(rx, PROTO.TCP, tcpPayload({
      src: rx.ip.dst, dst: rx.ip.src, srcPort: seg.dstPort, dstPort: seg.srcPort,
      seq: 0, ack: (seg.seq + 1) >>> 0, flags: TCP_FLAG.RST | TCP_FLAG.ACK,
    }));
  };

  const onDhcp = (rx, dgram) => {
    const m = parseDhcp(dgram.data);
    if (!m || m.op !== 1) return;
    const clientMac = macText(m.chaddr);
    record('dhcp', { at: us(), dir: 'in', type: DHCP_TYPE_NAME[m.type] ?? `type-${m.type}`, xid: m.xid, mac: clientMac });
    if (m.type !== DHCP.DISCOVER && m.type !== DHCP.REQUEST) return;
    const replyType = m.type === DHCP.DISCOVER ? DHCP.OFFER : DHCP.ACK;
    const payloadData = dhcpServerReply(replyType, dgram.data, dhcp);
    record('dhcp', { at: us(), dir: 'out', type: DHCP_TYPE_NAME[replyType], xid: m.xid, ip: dhcp.ip, server: dhcp.gateway });
    if (replyType === DHCP.ACK) seen(m.chaddr, dhcp.ip);
    const flags = dgram.data.readUInt16BE(10);
    const broadcast = Boolean(flags & 0x8000) || ipText(rx.ip.src) === '0.0.0.0';
    const srcIp = ipBytes(dhcp.gateway);
    const dstIp = broadcast ? ALL_IP : ipBytes(dhcp.ip);
    const dstMac = broadcast ? BROADCAST_MAC : Buffer.from(rx.srcMac);
    deliverToDevice(ipv4Frame({
      dstMac, srcMac: ETHERNET_HOST_MAC, src: srcIp, dst: dstIp, proto: PROTO.UDP,
      payload: udpPayload({ src: srcIp, dst: dstIp, srcPort: DHCP_SERVER_PORT, dstPort: DHCP_CLIENT_PORT, data: payloadData }),
    }));
  };

  const onNtp = (rx, dgram, reply) => {
    const now = io.nowUs();
    const q = parseNtp(dgram.data);
    const bytes = ntpReply(dgram.data, epochUs + now);
    record('ntp', {
      ...target(ipText(rx.ip.dst), NTP_PORT), version: q?.version ?? null, mode: q?.mode ?? null, answered: Boolean(bytes),
      ...(bytes ? { time: new Date((epochUs + now) / 1000).toISOString() } : {}),
    });
    if (bytes) reply(bytes);
  };

  const onUdp = (rx) => {
    if (rx.ip.payload.length < 8) return;
    const dgram = parseUdp(rx.ip.payload);
    if (dhcp && dgram.dstPort === DHCP_SERVER_PORT) { onDhcp(rx, dgram); return; }
    const reply = (data, srcPort = dgram.dstPort) => ipTo(rx, PROTO.UDP, udpPayload({
      src: rx.ip.dst, dst: rx.ip.src, srcPort, dstPort: dgram.srcPort, data,
    }));
    if (dgram.dstPort === DNS_PORT) {
      const { name, answer, reply: bytes } = dnsAnswer(dgram.data, lookup);
      if (answer) resolvedAs.set(answer, name);
      record('dns', { name, answer });
      reply(bytes);
      return;
    }
    const dst = rx.ip.dst;
    if (dst[0] === 255 && dst[1] === 255 && dst[2] === 255 && dst[3] === 255) return;
    if (ntp && dgram.dstPort === NTP_PORT) { onNtp(rx, dgram, reply); return; }
    const answered = udpEcho.includes(dgram.dstPort);
    record('udp', { to: `${ipText(rx.ip.dst)}:${dgram.dstPort}`, bytes: dgram.data.length, data: dgram.data.toString('base64'), answered });
    if (answered) reply(dgram.data);
  };

  const processFrame = (frame) => {
    if (!frame || frame.length < 14) return;
    const rx = parseFrame(frame);
    if (rx.type === ETH.ARP) {
      if (frame.length < 42) return;
      const sender = ipText(rx.arp.senderIp);
      const senderMac = macText(arpSenderMac(frame));
      seen(rx.srcMac, sender);
      if (rx.arp.op === 2 && sender !== '0.0.0.0') {
        const cbs = arpWaits.get(sender);
        arpWaits.delete(sender);
        for (const cb of cbs ?? []) cb(senderMac);
        return;
      }
      if (rx.arp.op === 1 && sender !== '0.0.0.0' && ipText(rx.arp.targetIp) !== sender) {
        arp++;
        deliverToDevice(arpReply(rx.arp, frame, ETHERNET_HOST_MAC));
      }
      return;
    }
    if (!rx.ip) return;
    seenIpFrame(rx.srcMac, rx.ip.src);
    if (rx.ip.proto === PROTO.UDP) onUdp(rx);
    else if (rx.ip.proto === PROTO.TCP && rx.ip.payload.length >= 20) onTcp(rx, parseTcp(rx.ip.payload));
    else if (rx.ip.proto === PROTO.ICMP && rx.ip.payload.length >= 8 && rx.ip.payload[0] === 8) {
      icmp++;
      ipTo(rx, PROTO.ICMP, icmpEchoReply(rx.ip.payload));
    }
  };

  const client = createLanClient({
    send: (frame) => { clientSent = true; deliverToDevice(frame); },
    hostMac: ETHERNET_HOST_MAC, address: clientAddress, nowUs: io.nowUs, after, emit: io.emit,
  });
  const broker = mqtt ? createBroker({ config: mqtt, nowUs: io.nowUs, after, emit: io.emit, mark: io.mark }) : null;

  return {
    batch,
    enqueue,
    after,
    fromDevice(frame) {
      if (!getLink()) return;
      batch(() => {
        if (!getLink()) return;
        framesFromDevice++;
        processFrame(Buffer.from(frame));
      });
    },
    announceStation(mac, ip) {
      seen(mac, ip);
    },
    request(args) {
      batch(() => {
        if (!getLink()) { client.request(args, { blocked: 'link-down' }); return; }
        const targetStation = args.host
          ? (station && station.ip === args.host ? station : { ip: args.host, resolve: resolveMac })
          : station;
        client.request(args, targetStation);
      });
    },
    mqttPublish(args) {
      batch(() => broker.publish(args));
    },
    mqttDisconnect(args) {
      batch(() => broker.disconnect(args));
    },
    dropAll(reason = 'lan-down') {
      batch(() => {
        for (const s of streams.values()) s.tx?.stop();
        streams.clear();
        arpWaits.clear();
        broker?.dropAll(reason);
        client.clear();
      });
    },
    resetStation() {
      station = null;
      lastSeenIp = -1;
      arpCache.clear();
      arpWaits.clear();
    },
    state: () => ({
      station,
      frames: { fromDevice: framesFromDevice, toDevice: framesToDevice },
      arp,
      icmp,
      tcpConnections: tcp,
      ntp: ntp ? { address: ntp.address, time: ntp.time } : null,
      dhcpConfig: dhcp ? { ...dhcp } : null,
      dhcp: log.dhcp,
      dns: log.dns,
      http: log.http,
      udp: log.udp,
      ntpRequests: log.ntp,
      tls: log.tls,
      connections: log.connections,
      requests: client.state(),
      mqtt: broker ? { address: mqtt.address, port: mqtt.port, auth: mqtt.users ? 'users' : 'anonymous', ...broker.state() } : null,
    }),
  };
}
