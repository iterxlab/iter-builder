/**
 * [INPUT]: 依赖 ./packets 的帧编解码（以太网/ARP/IPv4/UDP/TCP/ICMP、DNS 客户端一侧）、./tcp-sender 的发送半边；帧经 io.wifiStation 的 send 上空口（../../world/wifi-air），仿真定时器由调用方给出。
 * [OUTPUT]: 对外提供 createStation({send, after, nowUs}) → {up(lease, mac), down(), onFrame(frame), resolve(name, cb), connect(ip, port, handlers), listen(port, onAccept), unlisten(port), udp(localPort, onDatagram), ping(ip, cb)}、
 *           STATION_TCP（MSS、接收窗口、临时端口范围）。
 * [POS]: sim/devices/net 的“模组里的 TCP/IP 协议栈”：AT 固件 Wi-Fi 模组（esp-at）的站点一侧，与 wifi-ap 的虚拟局域网说真实的以太网帧，
 *        所以模组的连接与 ESP32 固件的连接在虚拟局域网里是同一种事实（connections、http、mqtt、udp 记录，request 动作连模组的服务器）。
 *        依据：ARP RFC 826（拿到地址后发一次免费 ARP 宣告，RFC 5227 §3；虚拟局域网据此看见站点）、TCP RFC 9293（三次握手、按序收、FIN/RST）、UDP RFC 768、DNS RFC 1035、ICMP 回显 RFC 792。
 *        发送半边与虚拟主机共用 ./tcp-sender（按对方窗口与 MSS 分段，未确认的保留，RFC 6298 重传）；收下的数据立即确认（lwIP 的延迟确认不建模：虚拟局域网上对方的行为不依赖它）。
 *        数值：TCP_MSS 1460 取 ESP8266_NONOS_SDK third_party/include/lwipopts.h；接收窗口在那里是运行时寄存器（TCP_WND = *(volatile uint32*)0x600011F0），SDK 没有公开取值，
 *        这里通告 lwIP opt.h 的缺省 4 × TCP_MSS = 5840——它只决定虚拟主机怎样给模组分段（每段一条 +IPD），不改变到达的字节；
 *        本地端口：NONOS SDK lwIP tcp.c 的 tcp_new_port 在 [1024, 0x7fff) 里取随机数，这里在同一范围内按序取（确定、不撞号）；初始序号同样按序给出（虚拟链路不丢帧，不必随机）。
 *        对方不应答（热点断电）时 SYN、DNS、PING 停在等待：重传次数与超时没有可引用的值，不在这里猜结局，由调用方的固件超时决定。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { arpFrame, arpSenderMac, dnsQuery, dnsReply, ETH, icmpEchoRequest, ipBytes, ipText, ipv4Frame, mssOption, parseFrame, parseTcp, parseUdp, PROTO, TCP_FLAG, tcpPayload, udpPayload } from './packets.mjs';
import { createTcpSender } from './tcp-sender.mjs';

export const STATION_TCP = Object.freeze({ mss: 1460, window: 4 * 1460, portFirst: 1024, portEnd: 0x7fff });
/* RFC 9293 §3.7.1：对方 SYN 没带 MSS 选项时按 536 发 */
const DEFAULT_MSS = 536;
const DNS_PORT = 53;
const macBytes = (text) => {
  const out = Buffer.allocUnsafe(6);
  for (let i = 0; i < 6; i++) out[i] = parseInt(text.slice(i * 3, i * 3 + 2), 16);
  return out;
};
const ipKey = (b) => ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
const sameSubnet = (a, b, mask) => (
  ((a[0] ^ b[0]) & mask[0]) === 0 &&
  ((a[1] ^ b[1]) & mask[1]) === 0 &&
  ((a[2] ^ b[2]) & mask[2]) === 0 &&
  ((a[3] ^ b[3]) & mask[3]) === 0
);
const sameIp = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

export function createStation({ send, after, nowUs }) {
  let me = null; // {ip, ipText, mac, gateway, netmask, dns}（Buffer）
  const arp = new Map(); const waiting = new Map(); // 下一跳 32 位 IPv4 键 → MAC / 等着它的 IP 包
  const connsByPort = new Map(); const listeners = new Map(); const udps = new Map(); const dnsPending = new Map(); const pings = new Map();
  let nextPort = STATION_TCP.portFirst; let iss = 1; let dnsId = 0; let pingSeq = 0;

  const addConn = (c) => {
    const slot = connsByPort.get(c.localPort);
    if (slot === undefined) connsByPort.set(c.localPort, c);
    else if (Array.isArray(slot)) slot.push(c);
    else connsByPort.set(c.localPort, [slot, c]);
  };
  const removeConn = (c) => {
    const slot = connsByPort.get(c.localPort);
    if (slot === c) { connsByPort.delete(c.localPort); return; }
    if (Array.isArray(slot)) {
      const idx = slot.indexOf(c);
      if (idx >= 0) slot.splice(idx, 1);
      if (slot.length === 0) connsByPort.delete(c.localPort);
      else if (slot.length === 1) connsByPort.set(c.localPort, slot[0]);
    }
  };
  const findConn = (localPort, ipBuf, peerPort) => {
    const slot = connsByPort.get(localPort);
    if (slot === undefined) return undefined;
    if (!Array.isArray(slot)) return slot.port === peerPort && sameIp(slot.ip, ipBuf) ? slot : undefined;
    for (let i = 0; i < slot.length; i++) {
      const c = slot[i];
      if (c.port === peerPort && sameIp(c.ip, ipBuf)) return c;
    }
    return undefined;
  };
  const ephemeral = () => {
    for (;;) {
      const p = nextPort; nextPort = nextPort + 1 >= STATION_TCP.portEnd ? STATION_TCP.portFirst : nextPort + 1;
      if (udps.has(p) || listeners.has(p) || connsByPort.has(p)) continue;
      return p;
    }
  };

  /* ---------------- IP 层：下一跳（同网段直达，否则网关）先经 ARP 拿 MAC ---------------- */
  const ipOut = (dst, proto, payload) => {
    if (!me) return;
    const hopBuf = sameSubnet(dst, me.ip, me.netmask) ? dst : me.gateway;
    const hop = ipKey(hopBuf);
    const mac = arp.get(hop);
    if (mac) {
      send(ipv4Frame({ dstMac: mac, srcMac: me.mac, src: me.ip, dst, proto, payload }));
      return;
    }
    const frame = (resolvedMac) => ipv4Frame({ dstMac: resolvedMac, srcMac: me.mac, src: me.ip, dst, proto, payload });
    const q = waiting.get(hop);
    if (q) { q.push(frame); return; }
    /* 先排上这一包再问：虚拟局域网同步应答，ARP 应答可能在 send 返回前就到了 */
    waiting.set(hop, [frame]);
    send(arpFrame({ op: 1, senderMac: me.mac, senderIp: me.ip, targetIp: hopBuf }));
  };
  const onArp = (rx, frame) => {
    const sender = ipKey(rx.arp.senderIp);
    if (rx.arp.op === 2 || (rx.arp.op === 1 && sender !== 0)) {
      const resolvedMac = Buffer.from(arpSenderMac(frame));
      arp.set(sender, resolvedMac);
      const queued = waiting.get(sender); waiting.delete(sender);
      if (queued) for (let i = 0; i < queued.length; i++) send(queued[i](resolvedMac));
    }
    if (rx.arp.op === 1 && sameIp(rx.arp.targetIp, me.ip)) {
      send(arpFrame({ op: 2, senderMac: me.mac, senderIp: me.ip, targetMac: Buffer.from(arpSenderMac(frame)), targetIp: Buffer.from(rx.arp.senderIp) }));
    }
  };

  /* ---------------- TCP ---------------- */
  const segment = (c, flags, data, seq = c.tx ? c.tx.nxt() : c.iss, extra = {}) => {
    ipOut(c.ip, PROTO.TCP, tcpPayload({ src: me.ip, dst: c.ip, srcPort: c.localPort, dstPort: c.port, seq, ack: c.rcvNxt, flags, data, window: STATION_TCP.window, ...extra }));
  };
  const rst = (rx, seg) => {
    /* RFC 9293 §3.10.7.1：没有连接的端口收到段回 RST（带 ACK 的段用它的确认号作序号，否则序号 0 并确认它占的序号） */
    const hasAck = seg.flags & TCP_FLAG.ACK; const len = seg.data.length + (seg.flags & TCP_FLAG.SYN ? 1 : 0) + (seg.flags & TCP_FLAG.FIN ? 1 : 0);
    const dst = Buffer.from(rx.ip.src);
    ipOut(dst, PROTO.TCP, tcpPayload({ src: me.ip, dst, srcPort: seg.dstPort, dstPort: seg.srcPort, seq: hasAck ? seg.ack : 0, ack: (seg.seq + len) >>> 0, flags: TCP_FLAG.RST | (hasAck ? 0 : TCP_FLAG.ACK), window: 0 }));
  };
  /* 连接作废（RST、断链）：立即拆掉 */
  const finish = (c, how) => {
    if (c.state === 'closed') return;
    c.state = 'closed'; c.tx?.stop(); removeConn(c);
    if (!c.notified) { c.notified = true; c.h.closed?.(how); }
  };
  /* 两个方向的 FIN 都有了：告诉调用方连接结束；我们的 FIN 被确认后再拆（LAST-ACK / TIME-WAIT 不对外可见） */
  const ended = (c) => {
    if (!c.notified) { c.notified = true; c.h.closed?.(c.localFirst ? 'local' : 'peer'); }
    if (c.tx.done()) { c.state = 'closed'; c.tx.stop(); removeConn(c); }
  };
  const establish = (c, ack, wnd, mss) => {
    c.state = 'established';
    c.tx = createTcpSender({ start: ack, wnd, mss, after, transmit: (flags, seq, data) => { if (c.state !== 'closed') segment(c, flags, data, seq); } });
  };
  /* 已确认到 una：之前写入的数据交付完成的回调依次触发 */
  const settleAcks = (c) => {
    const una = c.tx.una();
    const marks = c.marks;
    while (c.marksHead < marks.length && ((una - marks[c.marksHead].end) | 0) >= 0) {
      const m = marks[c.marksHead];
      marks[c.marksHead++] = undefined;
      m.fn();
    }
    if (c.marksHead === marks.length) { marks.length = 0; c.marksHead = 0; }
  };
  const handle = (c) => ({
    write(bytes, onAcked) {
      if (c.state !== 'established' || c.closing) return false;
      c.written = (c.written + bytes.length) >>> 0;
      if (onAcked) c.marks.push({ end: c.written, fn: onAcked });
      c.tx.write(bytes);
      return true;
    },
    close() {
      if (c.state === 'closed' || c.closing) return;
      c.closing = true; c.localFirst = !c.peerFin;
      if (c.tx) c.tx.close(); else { segment(c, TCP_FLAG.RST | TCP_FLAG.ACK); finish(c, 'local'); }
    },
    abort() { if (c.state === 'closed') return; segment(c, TCP_FLAG.RST | TCP_FLAG.ACK); finish(c, 'local'); },
    get remote() { return { ip: ipText(c.ip), port: c.port }; },
    get localPort() { return c.localPort; },
    get state() { return c.state; },
  });
  const onTcp = (rx) => {
    const tcp = rx.ip.payload; const seg = parseTcp(tcp);
    const c = findConn(seg.dstPort, rx.ip.src, seg.srcPort);
    if (!c) {
      const l = listeners.get(seg.dstPort);
      if (l && (seg.flags & (TCP_FLAG.SYN | TCP_FLAG.ACK | TCP_FLAG.RST)) === TCP_FLAG.SYN) {
        const n = { ip: Buffer.from(rx.ip.src), port: seg.srcPort, localPort: seg.dstPort, iss: (iss++ * 1000) >>> 0, rcvNxt: (seg.seq + 1) >>> 0,
          state: 'syn-received', peerMss: mssOption(tcp) ?? DEFAULT_MSS, tx: null, h: {}, marks: [], marksHead: 0, written: 0, closing: false, peerFin: false, accept: l };
        addConn(n);
        segment(n, TCP_FLAG.SYN | TCP_FLAG.ACK, undefined, n.iss, { mss: STATION_TCP.mss });
        return;
      }
      if (!(seg.flags & TCP_FLAG.RST)) rst(rx, seg);
      return;
    }
    if (seg.flags & TCP_FLAG.RST) { finish(c, c.state === 'syn-sent' ? 'refused' : 'reset'); return; }
    if (c.state === 'syn-sent') {
      if ((seg.flags & (TCP_FLAG.SYN | TCP_FLAG.ACK)) !== (TCP_FLAG.SYN | TCP_FLAG.ACK) || seg.ack !== ((c.iss + 1) >>> 0)) return;
      c.rcvNxt = (seg.seq + 1) >>> 0;
      establish(c, seg.ack, tcp.readUInt16BE(14), mssOption(tcp) ?? DEFAULT_MSS);
      segment(c, TCP_FLAG.ACK);
      c.h.connected?.();
      return;
    }
    if (c.state === 'syn-received') {
      if (!(seg.flags & TCP_FLAG.ACK) || seg.ack !== ((c.iss + 1) >>> 0)) return;
      establish(c, seg.ack, tcp.readUInt16BE(14), c.peerMss);
      c.h = c.accept(handle(c)) ?? {};
    }
    if (seg.flags & TCP_FLAG.ACK) { c.tx.onAck(seg.ack, tcp.readUInt16BE(14)); settleAcks(c); }
    let fresh = false;
    if (seg.data.length && seg.seq === c.rcvNxt && !c.peerFin) { c.rcvNxt = (c.rcvNxt + seg.data.length) >>> 0; fresh = true; }
    const fin = Boolean(seg.flags & TCP_FLAG.FIN) && ((seg.seq + seg.data.length) >>> 0) === c.rcvNxt && !c.peerFin;
    if (fin) { c.peerFin = true; c.rcvNxt = (c.rcvNxt + 1) >>> 0; }
    c.tx.pump();
    if (seg.data.length || fin) segment(c, TCP_FLAG.ACK);
    if (fresh) c.h.data?.(Buffer.from(seg.data));
    if (c.state === 'closed') return;
    /* 对方关了写端：模组随之关闭（FIN 在待发数据之后）；我们先关的，对方的 FIN 到了才算结束 */
    if (fin && !c.closing) { c.closing = true; c.tx.close(); }
    if (c.peerFin && c.closing) ended(c);
  };

  /* ---------------- UDP 与 DNS、ICMP ---------------- */
  const onUdp = (rx) => {
    const d = parseUdp(rx.ip.payload);
    if (d.srcPort === DNS_PORT && dnsPending.has(d.dstPort)) {
      const r = dnsReply(d.data); const q = dnsPending.get(d.dstPort);
      if (!r || r.id !== q.id) return;
      dnsPending.delete(d.dstPort);
      q.cb(r.rcode === 0 ? r.address : null);
      return;
    }
    udps.get(d.dstPort)?.(Buffer.from(d.data), ipText(rx.ip.src), d.srcPort);
  };
  const onIcmp = (rx) => {
    const p = rx.ip.payload;
    if (p[0] !== 0) return;
    const seq = p.readUInt16BE(6);
    const q = pings.get(seq);
    if (!q) return;
    pings.delete(seq);
    q.cb(nowUs() - q.at);
  };

  return {
    /** 关联并拿到地址：发一次免费 ARP 宣告（RFC 5227 §3），虚拟局域网据此认出站点 */
    up(lease, mac) {
      me = { ip: ipBytes(lease.ip), gateway: ipBytes(lease.gateway), netmask: ipBytes(lease.netmask), dns: ipBytes(lease.dns), mac: macBytes(mac) };
      send(arpFrame({ op: 1, senderMac: me.mac, senderIp: me.ip, targetIp: me.ip }));
    },
    /** 断开：所有连接作废（不发任何段：链路已经没了），等待中的查询不再有结局 */
    down() {
      const list = [];
      for (const slot of connsByPort.values()) {
        if (Array.isArray(slot)) for (let i = 0; i < slot.length; i++) list.push(slot[i]);
        else list.push(slot);
      }
      for (let i = 0; i < list.length; i++) finish(list[i], 'link-down');
      me = null; arp.clear(); waiting.clear(); dnsPending.clear(); pings.clear();
    },
    onFrame(frame) {
      if (!me) return;
      const rx = parseFrame(frame);
      if (rx.type === ETH.ARP) { onArp(rx, frame); return; }
      if (!rx.ip || !sameIp(rx.ip.dst, me.ip)) return;
      if (rx.ip.proto === PROTO.TCP) onTcp(rx);
      else if (rx.ip.proto === PROTO.UDP) onUdp(rx);
      else if (rx.ip.proto === PROTO.ICMP) onIcmp(rx);
    },
    /** A 记录查询；cb(地址 | null)（null = 名字不存在或服务器拒绝） */
    resolve(name, cb) {
      if (!me) return;
      const port = ephemeral(); const id = (++dnsId) & 0xffff;
      dnsPending.set(port, { id, cb });
      ipOut(me.dns, PROTO.UDP, udpPayload({ src: me.ip, dst: me.dns, srcPort: port, dstPort: DNS_PORT, data: dnsQuery(id, name) }));
    },
    /** 主动打开：handlers {connected(), refused(), data(bytes), closed(how)}；返回连接句柄 */
    connect(ip, port, handlers) {
      if (!me) return null;
      const localPort = ephemeral();
      const c = { ip: ipBytes(ip), port, localPort, iss: (iss++ * 1000) >>> 0, rcvNxt: 0, state: 'syn-sent', tx: null, h: handlers, marks: [], marksHead: 0, written: 0, closing: false, peerFin: false };
      addConn(c);
      segment(c, TCP_FLAG.SYN, undefined, c.iss, { mss: STATION_TCP.mss });
      return handle(c);
    },
    /** 被动打开：onAccept(句柄) → handlers；没有监听的端口收到 SYN 回 RST */
    listen(port, onAccept) { listeners.set(port, onAccept); },
    unlisten(port) { listeners.delete(port); },
    /** UDP：localPort 为 null 时取临时端口；返回 {port, send(data, ip, port), close()} */
    udp(localPort, onDatagram) {
      const port = localPort ?? ephemeral();
      udps.set(port, onDatagram);
      return {
        port,
        send: (data, ip, to) => {
          if (!me) return;
          const dst = ipBytes(ip);
          ipOut(dst, PROTO.UDP, udpPayload({ src: me.ip, dst, srcPort: port, dstPort: to, data }));
        },
        close: () => udps.delete(port),
      };
    },
    /** ICMP 回显：cb(往返微秒) */
    ping(ip, cb) {
      if (!me) return;
      const seq = (++pingSeq) & 0xffff;
      pings.set(seq, { at: nowUs(), cb });
      ipOut(ipBytes(ip), PROTO.ICMP, icmpEchoRequest({ id: 1, seq }));
    },
    get address() { return me ? ipText(me.ip) : null; },
  };
}
