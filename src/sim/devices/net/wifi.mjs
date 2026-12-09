/**
 * [INPUT]: 依赖 ../define 的 any、flag、oneOf，./packets 的报文编解码、./tcp-sender 的发送半边（窗口、MSS、重传）、./lan-client 的主动 HTTP 客户端、./mqtt-broker 的虚拟 broker，引擎的 wifi 帧通道，io.nowUs / io.after（仿真时钟与定时器）。
 * [OUTPUT]: 对外提供 MQTT_TOPIC_ABSENT（没人发布过的主题读作的值）、wifiAp 设备定义（request / mqtt-publish / mqtt-disconnect 动作、HTTP 与 MQTT 状态）、LAN_CLIENT_ADDRESS、NTP_DEFAULTS（虚拟时间服务器的缺省地址、时刻与域名）。
 * [POS]: sim/devices/net 的电脑侧 Wi-Fi；站点是 ESP32 族固件时关联与 DHCP 由 esp-emu 内建 AP 完成（密码错就真连不上），站点是电路里的 Wi-Fi 模组（esp-at）时由 ../../world/wifi-air 按同样的判据与地址完成
 *        （stationIp / gateway 参数只作用于模组站点），这里是 AP 后面的虚拟局域网：ARP、ICMP、DNS、NTP、UDP 回显、被动打开的 TCP（HTTP 与 broker 共用一条发送路径：按对方接收窗口与 MSS 分段、按确认推进、两端各自 FIN）+ HTTP。
 *        设备断电（{device, power: false}）只撤下虚拟局域网（不再接帧、不再应答）；关联由模拟器软 AP 维持，固件看不到断连（见 power 处的 FIXME）。
 *        应答内容全部来自电路数据，不接真实互联网；未声明的目标如实拒绝（NXDOMAIN、404、RST）。
 *        时间是网络的公共事实：NTP 时间服务器缺省开启，时刻 = ntp.time + 仿真时钟（同一固件同一电路，每次得到同样的字节）；ntp.hosts 里的域名解析到 ntp.address，
 *        任何地址上的 UDP 123 客户端模式请求都按 RFC 5905 应答（与 HTTP 一样，AP 后面只有一台虚拟主机）；ntp: false 关掉。
 *        provisioned（缺省 true）：固件启动前把这台热点的凭据写进 Wi-Fi 驱动的 NVS（../../esp/provision.mjs），模拟已配过网的设备；设备本身只把它当参数带着。
 *        TLS 不应答：认出 ClientHello 就记下目标与 SNI（tls），然后 RST，不伪造握手。连接尝试（connections）带目标、固件用来解析它的域名与结局。
 *        mqtt（缺省 false）声明一台虚拟 MQTT broker：任何地址上的 broker 端口交给 ./mqtt-broker（TCP 同上），连接结局 'mqtt'；
 *        broker 域名解析到 mqtt.address；首段是 TLS 时照旧记 SNI 后 RST，声明了 broker 时 8883 也接受、只为记下 TLS。断电时 broker 的连接按非正常断开结束（遗嘱照发）。
 *        没有 broker 时虚拟主机只说 HTTP：首段既不是 HTTP 请求也不是 TLS 的连接（MQTT 等仿真里没有模型的对端）记成 outcome 'unanswered'（protocol：认得出的协议或 null；bytes、head：首段长度与开头），然后 RST；
 *        UDP 记录带 answered（发往 udpEcho 以外端口的报文没人应答）。请求头带 Upgrade（WebSocket 等）的 HTTP 请求同样记 unanswered（protocol 是要求的协议）后 RST，不拿 HTTP 应答冒充。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { any, flag, oneOf, observe } from '../define.mjs';
import { createHttpRequestBody, httpRequestHead, httpResponse, httpRoutesProblem } from './http-host.mjs';
import { createLanClient, requestProblem } from './lan-client.mjs';
import { createTcpSender } from './tcp-sender.mjs';
import { createBroker, mqttDisconnectProblem, mqttParam, mqttProblem, mqttPublishProblem } from './mqtt-broker.mjs';
import { MODULE_LEASE } from '../../world/wifi-air.mjs';
import { arpReply, clientProtocol, ETH, httpRequestStart, httpUpgrade, icmpEchoReply, ipText, ipv4Frame, mssOption, parseFrame, parseNtp, parseTcp, parseUdp, PROTO, TCP_FLAG, tcpPayload, udpPayload, dnsAnswer, ntpReply, tlsClientHello } from './packets.mjs';

const HOST_MAC = Buffer.from([0x02, 0x69, 0x74, 0x65, 0x72, 0x62]);
const DNS_PORT = 53;
const NTP_PORT = 123;
/* IANA 的 secure-mqtt 端口：声明了 broker 时虚拟主机也在这里接受连接，只为如实记下 MQTT over TLS 的 SNI 然后复位（没有证书体系，不伪造握手） */
const MQTT_TLS_PORT = 8883;
/* RFC 9293 §3.7.1：对方 SYN 没带 MSS 选项时按 536 发 */
const DEFAULT_MSS = 536;
/* 虚拟主机连接的初始序号（链路不丢帧、一次运行远到不了 2^32 字节，不必随机化） */
const STREAM_ISS = 1000;
const CONTINUE = Buffer.from('HTTP/1.1 100 Continue\r\n\r\n');
/* 无人应答的连接记下固件先发的前 32 字节（head）：够放下常见二进制协议用来认协议的固定头与可变头开头（MQTT CONNECT 是固定头 2–5 + 协议名 6–8 + 级别/标志/保活 4 字节）
 * 和文本协议首行的开头；再往后就是负载（MQTT 的客户端 ID、用户名、口令，消息正文），不搬进结果 */
const UNANSWERED_HEAD_BYTES = 32;
/* 没人发布过的主题：收到 0 条，没有最后一条 */
export const MQTT_TOPIC_ABSENT = Object.freeze({ count: 0, last: null });
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
/* 局域网上那台主动发 HTTP 请求的电脑的地址：RFC 5737 文档网段（TEST-NET-2），与 NTP 一样不会撞上热点网段或电路声明的主机；固件经网关回包 */
export const LAN_CLIENT_ADDRESS = '198.51.100.20';

/* 虚拟时间服务器：地址取 RFC 5737 的文档网段（不会与局域网或电路里声明的主机撞上）；域名是固件里常写的公共 NTP 名字，"*." 开头匹配任意子域 */
export const NTP_DEFAULTS = Object.freeze({
  time: '2026-01-01T00:00:00.000Z',
  address: '203.0.113.123',
  hosts: Object.freeze([
    'pool.ntp.org', '*.pool.ntp.org', 'time.nist.gov', '*.time.nist.gov', 'time.google.com', 'time1.google.com', 'time2.google.com', 'time3.google.com', 'time4.google.com',
    'time.cloudflare.com', 'time.windows.com', 'time.apple.com', 'time.asia.apple.com', 'time.euro.apple.com', 'time.aws.com',
    'ntp.aliyun.com', 'ntp1.aliyun.com', 'ntp2.aliyun.com', 'ntp3.aliyun.com', 'ntp4.aliyun.com', 'ntp5.aliyun.com', 'ntp6.aliyun.com', 'ntp7.aliyun.com',
    'ntp.tencent.com', 'ntp1.tencent.com', 'ntp2.tencent.com', 'ntp3.tencent.com', 'ntp4.tencent.com', 'ntp5.tencent.com', 'cn.ntp.org.cn', 'ntp.ntsc.ac.cn',
  ]),
});

/* ntp 参数：false 关掉；对象与缺省值合并。time 接受 ISO-8601（带时区）或 Unix 毫秒，规范成 ISO 字符串 */
const ntpParam = {
  default: { ...NTP_DEFAULTS, hosts: [...NTP_DEFAULTS.hosts] },
  required: false,
  parse: (raw) => {
    if (raw === false) return false;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { invalid: true };
    const merged = { ...NTP_DEFAULTS, hosts: [...NTP_DEFAULTS.hosts], ...raw };
    const ms = typeof merged.time === 'number' ? merged.time : Date.parse(merged.time);
    return { ...merged, time: Number.isFinite(ms) && ms >= 0 ? new Date(ms).toISOString() : null };
  },
  check: (v) => v === false || (!v.invalid && v.time !== null && IPV4.test(v.address) && Array.isArray(v.hosts) && v.hosts.every((h) => typeof h === 'string' && h.length > 0)
    && Object.keys(v).every((k) => ['time', 'address', 'hosts'].includes(k))),
  hint: 'false, or {time?: ISO-8601 or Unix ms (UTC at simulated t=0), address?: IPv4, hosts?: ["name", "*.suffix"]}',
};

/* 名字表查找：精确名字优先，其次 "*.后缀"（匹配一级或多级子域） */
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

export const wifiAp = {
  type: 'wifi-ap', needs: ['wifi'], pins: [], actions: ['request', 'mqtt-publish', 'mqtt-disconnect'],
  /* mqtt.topics / mqtt.retained 是按主题取值的表，只列收到过消息的主题：没人发布过的主题读作 {count: 0, last: null}、没有保留消息读作 null（absent），
   * 点值断言、时间窗断言与探针同一口径（../../world/checks 的 statePathReader） */
  observations: observe({
    string: 'ssid auth mqtt.address mqtt.auth', object: 'station frames ntp mqtt mqtt.topics mqtt.retained mqtt.dropped', number: 'frames.fromStation frames.toStation arp icmp tcpConnections mqtt.port',
    array: 'dns http udp ntpRequests tls connections requests mqtt.clients mqtt.subscriptions mqtt.published mqtt.delivered mqtt.connects mqtt.violations',
  }).map((o) => (o.path === 'mqtt.topics' ? { ...o, absent: MQTT_TOPIC_ABSENT } : o.path === 'mqtt.retained' ? { ...o, absent: null } : o)),
  params: {
    ssid: any('iterb'), password: any('iterb-password'), auth: oneOf(['wpa2-psk', 'wpa2-wpa3', 'wpa3-sae', 'open'], 'wpa2-psk'), dns: any({}), udpEcho: any([]), ntp: ntpParam, provisioned: flag(true),
    http: { ...any({}), hint: 'map of "/path" or "METHOD /path" to a text body or {status?, headers?, body?, captureBody?}' },
    clientAddress: { default: LAN_CLIENT_ADDRESS, required: false, parse: String, check: (v) => IPV4.test(v), hint: 'IPv4 address of the LAN computer that sends "request" actions' },
    stationIp: { default: MODULE_LEASE.ip, required: false, parse: String, check: (v) => IPV4.test(v), hint: 'IPv4 address DHCP gives a Wi-Fi module station (esp-at); the ESP32 firmware path always gets 192.168.4.2 from esp-emu' },
    gateway: { default: MODULE_LEASE.gateway, required: false, parse: String, check: (v) => IPV4.test(v), hint: 'gateway / DNS address DHCP gives a Wi-Fi module station (same /24 as stationIp)' },
    mqtt: mqttParam,
  },
  checkParams: ({ http, mqtt, stationIp, gateway }) => {
    if (stationIp.split('.').slice(0, 3).join('.') !== gateway.split('.').slice(0, 3).join('.') || stationIp === gateway) return `stationIp ${stationIp} and gateway ${gateway} must be two addresses in one /24`;
    const httpProblem = httpRoutesProblem(http); if (httpProblem) return `http: ${httpProblem}`;
    const problem = mqtt ? mqttProblem(mqtt) : null; return problem ? `mqtt: ${problem}` : null;
  },
  validate: { request: requestProblem, 'mqtt-publish': mqttPublishProblem, 'mqtt-disconnect': mqttDisconnectProblem },
  create(io) {
    const { ssid, password, auth, dns, http, udpEcho, ntp, clientAddress, mqtt, stationIp, gateway } = io.params;
    /* 电路声明的 dns 先查，再查 broker 与时间服务器的域名：同名时电路说了算 */
    const declared = nameTable(Object.entries(dns));
    const brokerNames = mqtt ? nameTable(mqtt.hosts.map((h) => [h, mqtt.address])) : () => undefined;
    const timeNames = ntp ? nameTable(ntp.hosts.map((h) => [h, ntp.address])) : () => undefined;
    const lookup = (name) => declared(name) ?? brokerNames(name) ?? timeNames(name);
    const epochUs = ntp ? Date.parse(ntp.time) * 1000 : 0;
    const log = { dns: [], http: [], udp: [], ntp: [], tls: [], connections: [] }; const streams = new Map(); const resolvedAs = new Map();
    const hasHttp = Object.keys(http).length > 0;
    let station = null; let lastStationIp = -1; let frames = 0; let arp = 0; let icmp = 0; let tcp = 0; let txToStation = 0;
    const toStation = (frame) => { txToStation++; send(frame); };
    const ipTo = (rx, proto, payload) => toStation(ipv4Frame({ dstMac: rx.srcMac, srcMac: HOST_MAC, src: rx.ip.dst, dst: rx.ip.src, proto, payload }));
    const record = (kind, entry) => { log[kind].push(entry); io.emit(kind, { ...entry }); return entry; };
    /* 目标 + 固件解析到这个地址时用的域名（没经 DNS 的直连地址没有 name） */
    const target = (ip, port) => ({ to: `${ip}:${port}`, ...(resolvedAs.has(ip) ? { name: resolvedAs.get(ip) } : {}) });
    /* ---------------- 虚拟主机的 TCP（被动打开） ----------------
     * 固件发起、被虚拟主机接受的每条连接都走同一条发送路径（tcp-sender.mjs，与 lan-client 共用）：按对方通告的接收窗口与 MSS 分段，
     * 固件的 TCP 栈丢掉的段（lwIP 交不给应用时丢新段）按 RFC 6298 超时重传；两端各自 FIN，收到 RST 即作废。连接上说什么由“应用”决定：broker 端口交给 broker 会话，其余端口是只会说 HTTP 的虚拟主机，
     * 两者共用开头的识别：首段是 TLS ClientHello 就记下 SNI 后复位（没有证书体系，不伪造握手）。 */
    /* 发一段：seq 缺省是发送半边的下一个序号（建立前是 SYN-ACK 的 ISS）；带上当前确认号，所以数据段同时就是确认 */
    const segmentOut = (s, flags, data, seq = s.tx ? s.tx.nxt() : STREAM_ISS) => {
      ipTo(s.addr, PROTO.TCP, tcpPayload({ src: s.addr.ip.dst, dst: s.addr.ip.src, srcPort: s.port, dstPort: s.peerPort, seq, ack: s.rcvNxt, flags, data }));
      s.acked = true;
    };
    /* 应用写字节与关闭：关闭 = 待发数据发完后发 FIN */
    const linkOf = (s) => ({
      write: (bytes) => { if (!s.closing) s.tx.write(bytes); },
      close: () => { s.closing = true; s.tx.close(); },
      reset: () => reset(s),
    });
    const drop = (s) => { s.tx?.stop(); streams.delete(s.key); s.app?.closed(); };
    const reset = (s) => { segmentOut(s, TCP_FLAG.RST | TCP_FLAG.ACK); drop(s); };
    /* kind：'mqtt'（broker 端口）| 'http'（声明了 http 的虚拟主机）| 'tls-only'（声明了 broker、没有 http 时的 8883：只为记下 TLS） */
    const openStream = (rx, seg, key, kind) => {
      /* 帧缓冲由引擎复用：地址拷出来，之后主动发包时照样用 */
      const addr = { srcMac: Buffer.from(rx.srcMac), ip: { src: Buffer.from(rx.ip.src), dst: Buffer.from(rx.ip.dst) } };
      const s = {
        key, addr, kind, attempt: record('connections', { ...target(ipText(rx.ip.dst), seg.dstPort), outcome: 'open' }),
        port: seg.dstPort, peerPort: seg.srcPort, state: 'syn-received', rcvNxt: (seg.seq + 1) >>> 0,
        mss: mssOption(rx.ip.payload) ?? DEFAULT_MSS, tx: null, first: Buffer.alloc(0),
        closing: false, peerFin: false, app: null, request: null, readBody: null, acked: false,
      };
      streams.set(key, s); tcp++;
      segmentOut(s, TCP_FLAG.SYN | TCP_FLAG.ACK);
    };
    /* 一条 HTTP 请求的正文齐了才走路由；应答后关闭连接。 */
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
    /* 应用还没定下来时，已到的字节决定这条连接是什么 */
    const onData = (s, data) => {
      if (s.app) { s.app.data(data); return; }
      if (s.readBody) { onHttpBody(s, data); return; }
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
      /* 既不像 HTTP 请求也不像 TLS：虚拟主机不懂这个协议（没声明 broker 时的 MQTT 之类仿真里没有模型的对端）。
       * 记下“无人应答”（认得出的协议、首段长度与开头），然后如实复位，不让固件对着一个永远不回话的对端空等 */
      if (s.kind === 'tls-only' || !httpRequestStart(s.first)) {
        Object.assign(s.attempt, { outcome: 'unanswered', protocol: clientProtocol(s.first), bytes: s.first.length, head: s.first.subarray(0, UNANSWERED_HEAD_BYTES).toString('base64') });
        reset(s);
        return;
      }
      const request = httpRequestHead(s.first);
      if (!request) return;
      /* 请求要求升级到别的协议（WebSocket 等）：虚拟主机没有这个协议的模型，按“无人应答”如实记下（protocol 是要求的协议）后复位，
       * 不拿声明的 HTTP 应答冒充——否则固件看到的是一个反复拒绝升级的服务器，宿主看到的却是“HTTP 200 已应答” */
      const upgrade = !request.status && httpUpgrade(s.first);
      if (upgrade) {
        Object.assign(s.attempt, { outcome: 'unanswered', protocol: upgrade, bytes: s.first.length, head: s.first.subarray(0, UNANSWERED_HEAD_BYTES).toString('base64') });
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
        if (s.state === 'syn-received' && seg.ack === STREAM_ISS + 1) {
          s.state = 'established';
          s.tx = createTcpSender({ start: seg.ack, wnd: tcpBytes.readUInt16BE(14), mss: s.mss, after: io.after,
            transmit: (flags, seq, data) => { if (streams.get(s.key) === s) segmentOut(s, flags, data, seq); } });
        }
        s.tx?.onAck(seg.ack, tcpBytes.readUInt16BE(14));
      }
      if (s.state !== 'established') return;
      s.acked = false;
      /* 按序的数据收下；重传的旧段只重新确认当前位置（重传的请求不会被应答两次） */
      if (seg.data.length && seg.seq === s.rcvNxt && !s.peerFin) { s.rcvNxt = (s.rcvNxt + seg.data.length) >>> 0; onData(s, seg.data); }
      if (!streams.has(s.key)) return;
      const fin = Boolean(seg.flags & TCP_FLAG.FIN) && ((seg.seq + seg.data.length) >>> 0) === s.rcvNxt && !s.peerFin;
      if (fin) { s.peerFin = true; s.rcvNxt = (s.rcvNxt + 1) >>> 0; }
      s.tx.pump();
      if (!s.acked && (seg.data.length || fin)) segmentOut(s, TCP_FLAG.ACK);
      /* 对方关了写端：broker 会话没收到 DISCONNECT 就是网络断开（发遗嘱）；我们这端随之关闭，FIN 在待发数据之后 */
      if (fin) {
        if (s.request && !s.app) respond(s, { status: 400 });
        s.app?.closed(); s.closing = true; s.tx.close();
      }
      if (s.peerFin && s.tx.done()) { s.tx.stop(); streams.delete(s.key); }
    };
    const onTcp = (rx, seg) => {
      /* 局域网客户端开的连接（固件是服务器）先认领，其余是固件当客户端连虚拟主机 */
      if (client.onSegment(rx, seg, rx.ip.payload)) return;
      const key = `${ipText(rx.ip.dst)}:${seg.dstPort}:${seg.srcPort}`;
      const stream = streams.get(key);
      if (stream && !(seg.flags & TCP_FLAG.SYN)) { onStream(stream, seg, rx.ip.payload); return; }
      if (!(seg.flags & TCP_FLAG.SYN)) return;
      /* broker 端口（任何地址：AP 后面只有一台虚拟主机）归 broker；声明了 http 时其余端口是 HTTP 主机；声明了 broker 而没有 http 时 8883 也接受，只为记下 TLS 的 SNI */
      const kind = mqtt && seg.dstPort === mqtt.port ? 'mqtt' : hasHttp ? 'http' : mqtt && seg.dstPort === MQTT_TLS_PORT ? 'tls-only' : null;
      if (kind) { openStream(rx, seg, key, kind); return; }
      record('connections', { ...target(ipText(rx.ip.dst), seg.dstPort), outcome: 'refused' });
      ipTo(rx, PROTO.TCP, tcpPayload({ src: rx.ip.dst, dst: rx.ip.src, srcPort: seg.dstPort, dstPort: seg.srcPort, seq: 0, ack: seg.seq + 1, flags: TCP_FLAG.RST | TCP_FLAG.ACK }));
    };
    const onNtp = (rx, dgram, reply) => {
      const us = io.nowUs(); const q = parseNtp(dgram.data);
      const bytes = ntpReply(dgram.data, epochUs + us);
      record('ntp', { ...target(ipText(rx.ip.dst), NTP_PORT), version: q?.version ?? null, mode: q?.mode ?? null, answered: Boolean(bytes), ...(bytes ? { time: new Date((epochUs + us) / 1000).toISOString() } : {}) });
      if (bytes) reply(bytes);
    };
    const onUdp = (rx) => {
      const dgram = parseUdp(rx.ip.payload);
      const reply = (data, srcPort = dgram.dstPort) => ipTo(rx, PROTO.UDP, udpPayload({ src: rx.ip.dst, dst: rx.ip.src, srcPort, dstPort: dgram.srcPort, data }));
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
    /* 局域网上的固件：发过 IP 包或 ARP（含拿到地址后的免费 ARP 宣告）的源地址；只连网不发包的服务器固件靠 ARP 宣告被看见 */
    const seen = (mac, ip) => {
      if (ip === '0.0.0.0' || station?.ip === ip) return;
      lastStationIp = -1;
      station = { mac: [...mac].map((b) => b.toString(16).padStart(2, '0')).join(':'), ip }; io.emit('station', station);
    };
    const onIp = (rx) => {
      const src = rx.ip.src;
      const ip32 = ((src[0] << 24) | (src[1] << 16) | (src[2] << 8) | src[3]) >>> 0;
      if (ip32 !== 0 && ip32 !== lastStationIp) {
        seen(rx.srcMac, ipText(src));
        lastStationIp = ip32;
      }
      if (rx.ip.proto === PROTO.UDP) onUdp(rx);
      else if (rx.ip.proto === PROTO.TCP) onTcp(rx, parseTcp(rx.ip.payload));
      else if (rx.ip.proto === PROTO.ICMP && rx.ip.payload[0] === 8) { icmp++; ipTo(rx, PROTO.ICMP, icmpEchoReply(rx.ip.payload)); }
    };
    const onFrame = (frame) => {
      frames++;
      const rx = parseFrame(frame);
      if (rx.type === ETH.ARP) {
        /* 地址探测（发送方 0.0.0.0，RFC 5227）和免费 ARP 问的是站点自己的地址，答了就成了地址冲突；其余都由虚拟网关接住 */
        const sender = ipText(rx.arp.senderIp);
        seen(rx.srcMac, sender);
        if (rx.arp.op === 1 && sender !== '0.0.0.0' && ipText(rx.arp.targetIp) !== sender) { arp++; toStation(arpReply(rx.arp, frame, HOST_MAC)); }
        return;
      }
      if (rx.ip) onIp(rx);
    };
    const send = io.wifi({ ssid, password, auth, stationIp, gateway }, onFrame);
    const client = createLanClient({ send: toStation, hostMac: HOST_MAC, address: clientAddress, nowUs: io.nowUs, after: io.after, emit: io.emit });
    const broker = mqtt ? createBroker({ config: mqtt, nowUs: io.nowUs, after: io.after, emit: io.emit, mark: io.mark }) : null;
    return {
      state: () => ({
        ssid, auth, station, frames: { fromStation: frames, toStation: txToStation }, arp, icmp, tcpConnections: tcp,
        ntp: ntp ? { address: ntp.address, time: ntp.time } : null,
        dns: log.dns, http: log.http, udp: log.udp, ntpRequests: log.ntp, tls: log.tls, connections: log.connections, requests: client.state(),
        mqtt: broker ? { address: mqtt.address, port: mqtt.port, auth: mqtt.users ? 'users' : 'anonymous', ...broker.state() } : null,
      }),
      actions: { request: (args) => client.request(args, station), 'mqtt-publish': (args) => broker.publish(args), 'mqtt-disconnect': (args) => broker.disconnect(args) },
      /* 断电只撤下 AP 后面的虚拟局域网：站点发来的帧不再有人接、也不再有应答，TCP 会话清空。
       * FIXME(esp-emu 0.51.0，临时缓解，不是修复)：关联与信标由模拟器内建软 AP 维持，WASM 接口只有 set_wifi_auth / set_wifi_config / wifi_rx_push（以太网帧，由软 AP 加密封装）/ wifi_tx_drain，
       *   没有关射频、停信标或发去认证的入口；软 AP 只在站点自己发 deauth/disassoc 时回到空闲。实测（C3，2026-11-03）：运行中把 SSID 与口令改掉，已关联站点 14 s 内仍是 WL_CONNECTED，
       *   也没有信标超时。所以固件看不到 WIFI_EVENT_STA_DISCONNECTED，只会看到 DNS/HTTP/UDP/TCP 无应答。触发条件：任何 {device: <wifi-ap>, power: false}。
       *   正确做法：上游提供软 AP 开关（或主机侧注入去认证帧）后，经端口（port.wifiLink）关掉射频、上电时恢复，固件即可看到断连与重连。 */
      power: (on) => { send.power?.(on); if (!on) { for (const s of streams.values()) s.tx?.stop(); streams.clear(); broker?.dropAll('lan-down'); client.clear(); station = null; } },
    };
  },
};
