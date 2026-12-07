/**
 * [INPUT]: 依赖 ../define 的 any、observe，./packets 的以太网 / ARP / IPv4 / UDP / ICMP 编解码，./dhcp 的 DHCP 客户端报文，./lan-client 的主动 HTTP 客户端与 requestProblem，
 *          io.softApPeer（../../esp/softap-peer：固件软 AP 的事实与数据帧）、io.nowUs / io.after / io.emit。
 * [OUTPUT]: 对外提供 wifiClient 设备定义（wifi-client：request 动作；state 的 associated / association / lease / dhcp / requests）、WIFI_CLIENT_DEFAULTS。
 * [POS]: sim/devices/net 的虚拟手机（Wi-Fi 站点）：连固件自己开的热点（WiFi.softAP + WebServer 这类“手机连热点开网页遥控”的项目），从固件的 DHCP 服务器租地址，再向固件的网页服务器发 HTTP。
 *        关联按真判据：SSID 必须是固件软 AP 的 SSID（不一样就不用这条链路，reason 'ssid-mismatch'）；认证与四次握手由 esp-emu 内建客户端与固件自己的认证者完成，
 *        口令（password）交给模拟器，错了握手失败、驱动不发 AP_STACONNECTED，这里就一直没有关联（reason 'wrong-password'）；WPA3-only 的软 AP 内建客户端不支持（'auth-unsupported'）。
 *        地址来自固件：DHCP DISCOVER / REQUEST 发给固件，OFFER / ACK 是固件 lwIP 的 dhcps 回的（RFC 2131，重发间隔 4 s 起加倍到 64 s，不加随机抖动以保持可复现）；租约到期续租不模型化（一次仿真远短于租期）。
 *        ARP：应答固件对自己地址的查询，发请求前按 ARP 解析目标（同网段直连，否则经网关），最多问 3 次。TCP / HTTP 走 lan-client，结局与 wifi-ap 的 request 同一套语义，
 *        另有 not-associated（还没关联上固件热点）与 no-lease（关联了、还没租到地址）。缺省目标是租约里的 DHCP 服务器（固件软 AP 的地址，Arduino 缺省 192.168.4.1）。
 *        断电：离开网络（租约、ARP、在途请求作废）；esp-emu 的内建客户端在 802.11 层不会因此断开（与 wifi-ap 断电同一限制，见 wifi.mjs 的 FIXME），固件看不到站点离开。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { any, observe } from '../define.mjs';
import { DHCP, DHCP_CLIENT_PORT, DHCP_SERVER_PORT, DHCP_TYPE_NAME, dhcpClientMessage, leaseOf, parseDhcp } from './dhcp.mjs';
import { createLanClient, requestProblem } from './lan-client.mjs';
import { arpFrame, ETH, icmpEchoReply, ipBytes, ipText, ipv4Frame, parseFrame, parseTcp, parseUdp, PROTO, TCP_FLAG, tcpPayload, udpPayload } from './packets.mjs';

export const WIFI_CLIENT_DEFAULTS = Object.freeze({ password: '', hostname: 'iterb-phone' });
const BROADCAST = Buffer.alloc(6, 0xff);
const ZERO_IP = ipBytes('0.0.0.0');
const ALL_IP = ipBytes('255.255.255.255');
/* RFC 2131 §4.1：第一次重发约 4 s，之后加倍，上限 64 s（这里不加 ±1 s 的随机抖动，同一固件同一电路每次相同） */
const DHCP_RETRY_US = 4_000_000; const DHCP_RETRY_MAX_US = 64_000_000;
/* ARP 请求重发：1 s 一次，最多 3 次（与 Linux 的 mcast_solicit 缺省值一致） */
const ARP_RETRY_US = 1_000_000; const ARP_TRIES = 3;
/* 软 AP 的认证方式里，内建客户端加入不了的（esp-emu 1.1.0：只支持 open 与 WPA2-PSK，WPA3-SAE-only 不支持） */
const UNJOINABLE_AUTH = new Set(['wpa3-psk', 'wpa3-ext-psk', 'wpa2-enterprise', 'wpa3-enterprise', 'wpa2-wpa3-enterprise', 'wpa-enterprise', 'wpa3-ent-192', 'wapi-psk', 'owe', 'wep']);
/* IEEE 802.11i 口令：8..63 个可打印 ASCII 字符；空串 = 不带口令（只能连 open 热点） */
const PASSPHRASE = /^[\x20-\x7e]{8,63}$/;

const HEX_LOWER = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const macBytes = (text) => Buffer.from(text.split(':').map((h) => parseInt(h, 16)));
const macText = (b) => `${HEX_LOWER[b[0]]}:${HEX_LOWER[b[1]]}:${HEX_LOWER[b[2]]}:${HEX_LOWER[b[3]]}:${HEX_LOWER[b[4]]}:${HEX_LOWER[b[5]]}`;
const ipNum = (t) => t.split('.').reduce((n, x) => ((n << 8) | Number(x)) >>> 0, 0);
const sameNet = (a, b, mask) => ((ipNum(a) & ipNum(mask)) >>> 0) === ((ipNum(b) & ipNum(mask)) >>> 0);

export const wifiClient = {
  type: 'wifi-client', needs: ['wifi-softap-peer'], pins: [], actions: ['request'],
  observations: observe({
    string: 'ssid mac lease.ip lease.server', boolean: 'associated', object: 'association lease frames', number: 'frames.toFirmware frames.fromFirmware arp',
    array: 'dhcp requests',
  }),
  params: {
    ssid: { default: undefined, required: true, parse: String, check: (v) => Buffer.byteLength(v, 'utf8') >= 1 && Buffer.byteLength(v, 'utf8') <= 32, hint: 'SSID of the firmware soft AP to join (1..32 bytes)' },
    password: { default: WIFI_CLIENT_DEFAULTS.password, required: false, parse: String, check: (v) => v === '' || PASSPHRASE.test(v), hint: 'WPA2 passphrase (8..63 printable ASCII), or "" for an open AP' },
    hostname: any(WIFI_CLIENT_DEFAULTS.hostname),
  },
  checkParams: ({ hostname }) => (typeof hostname === 'string' && /^[A-Za-z0-9-]{1,63}$/.test(hostname) ? null : 'hostname must be 1..63 letters, digits or "-" (DHCP option 12)'),
  validate: { request: requestProblem },
  create(io) {
    const { ssid, password, hostname } = io.params;
    let powered = true; let ap = { ssid: null, password: null, auth: null, started: false, active: false, stations: [] };
    let mac = null; let macBuf = null; let associated = false; let joinedAt = null; let leftAt = null;
    let lease = null; let leaseIpBuf = null; let dhcp = null; let xids = 0;
    const dhcpLog = []; const arpCache = new Map(); const arpWaits = new Map();
    let arpReplies = 0; let toFirmware = 0; let fromFirmware = 0;
    const us = () => Math.round(io.nowUs());

    const sendFrame = (frame) => { if (!associated) return; toFirmware++; link.send(frame); };
    const ipOut = (dstMac, dst, proto, payload) => sendFrame(ipv4Frame({ dstMac, srcMac: macBuf, src: leaseIpBuf, dst: ipBytes(dst), proto, payload }));

    /* ---------------- DHCP 客户端（RFC 2131 §4.4：INIT → SELECTING → REQUESTING → BOUND） ---------------- */
    const logDhcp = (dir, type, extra = {}) => { const e = { at: us(), dir, type: DHCP_TYPE_NAME[type] ?? `type-${type}`, ...extra }; dhcpLog.push(e); io.emit('dhcp', { ...e }); };
    const dhcpSend = (type, extra = {}) => {
      const data = dhcpClientMessage({ type, xid: dhcp.xid, mac: macBuf, hostname, ...extra });
      logDhcp('out', type, extra.requested ? { ip: extra.requested } : {});
      sendFrame(ipv4Frame({ dstMac: BROADCAST, srcMac: macBuf, src: ZERO_IP, dst: ALL_IP, proto: PROTO.UDP,
        payload: udpPayload({ src: ZERO_IP, dst: ALL_IP, srcPort: DHCP_CLIENT_PORT, dstPort: DHCP_SERVER_PORT, data }) }));
    };
    /* 一轮 DHCP：每轮一个 xid；没回应时按 RFC 2131 的间隔重发当前这一步 */
    const dhcpStart = () => {
      const round = { xid: (0x69746200 + ++xids) >>> 0, state: 'selecting', offer: null, wait: DHCP_RETRY_US };
      dhcp = round;
      dhcpSend(DHCP.DISCOVER);
      const retry = () => {
        if (dhcp !== round || round.state === 'bound' || !associated) return;
        if (round.state === 'selecting') dhcpSend(DHCP.DISCOVER);
        else dhcpSend(DHCP.REQUEST, { requested: round.offer.ip, server: round.offer.server });
        round.wait = Math.min(round.wait * 2, DHCP_RETRY_MAX_US);
        io.after(round.wait, retry);
      };
      io.after(round.wait, retry);
    };
    const onDhcp = (m) => {
      if (!dhcp || m.op !== 2 || m.xid !== dhcp.xid || macText(m.chaddr) !== mac) return;
      const offered = leaseOf(m);
      logDhcp('in', m.type, { ip: offered.ip, server: offered.server });
      if (m.type === DHCP.OFFER && dhcp.state === 'selecting') {
        dhcp.state = 'requesting'; dhcp.offer = offered;
        dhcpSend(DHCP.REQUEST, { requested: offered.ip, server: offered.server });
      } else if (m.type === DHCP.ACK && dhcp.state === 'requesting') {
        dhcp.state = 'bound';
        lease = { ...offered, server: offered.server ?? dhcp.offer.server, at: us() };
        leaseIpBuf = ipBytes(lease.ip);
        io.emit('lease', { ...lease });
      } else if (m.type === DHCP.NAK && dhcp.state === 'requesting') {
        dhcpStart();
      }
    };

    /* ---------------- ARP ---------------- */
    const arpAsk = (ip) => sendFrame(arpFrame({ op: 1, senderMac: macBuf, senderIp: leaseIpBuf, targetIp: ipBytes(ip) }));
    const resolve = (ip, cb) => {
      const hop = lease.netmask && !sameNet(ip, lease.ip, lease.netmask) ? lease.gateway : ip;
      if (!hop) return;
      if (arpCache.has(hop)) { cb(arpCache.get(hop)); return; }
      const waiting = arpWaits.get(hop);
      if (waiting) { waiting.push(cb); return; }
      arpWaits.set(hop, [cb]);
      let tries = 0;
      /* 问够次数没人答：放弃这一轮（等着的请求停在 pending 或到各自的 timeout），下一次请求重新问 */
      const ask = () => {
        if (!arpWaits.has(hop) || !lease) return;
        if (tries++ >= ARP_TRIES) { arpWaits.delete(hop); return; }
        arpAsk(hop); io.after(ARP_RETRY_US, ask);
      };
      ask();
    };
    const onArp = (rx, frame) => {
      const sender = ipText(rx.arp.senderIp); const senderMac = macText(frame.subarray(22, 28));
      if (sender !== '0.0.0.0') arpCache.set(sender, senderMac);
      if (rx.arp.op === 2) { const cbs = arpWaits.get(sender); arpWaits.delete(sender); for (const cb of cbs ?? []) cb(senderMac); return; }
      if (rx.arp.op === 1 && lease && ipText(rx.arp.targetIp) === lease.ip) {
        arpReplies++;
        sendFrame(arpFrame({ op: 2, senderMac: macBuf, senderIp: leaseIpBuf, targetMac: frame.subarray(22, 28), targetIp: rx.arp.senderIp }));
      }
    };

    const client = createLanClient({ send: sendFrame, hostMac: () => macBuf, address: () => lease?.ip ?? '0.0.0.0', nowUs: io.nowUs, after: io.after, emit: io.emit });

    const onFrame = (frame) => {
      if (!associated) return;
      fromFirmware++;
      const rx = parseFrame(frame);
      if (rx.type === ETH.ARP) { onArp(rx, frame); return; }
      if (!rx.ip) return;
      if (rx.ip.proto === PROTO.UDP) {
        const dgram = parseUdp(rx.ip.payload);
        if (dgram.dstPort === DHCP_CLIENT_PORT) { const m = parseDhcp(dgram.data); if (m) onDhcp(m); }
        return;
      }
      if (!lease || ipText(rx.ip.dst) !== lease.ip) return;
      if (rx.ip.proto === PROTO.TCP) {
        const seg = parseTcp(rx.ip.payload);
        if (client.onSegment(rx, seg, rx.ip.payload)) return;
        /* 手机上没有在听的端口：固件主动连过来就复位（RFC 9293 §3.10.7.1） */
        if (!(seg.flags & TCP_FLAG.RST)) {
          ipOut(rx.srcMac, ipText(rx.ip.src), PROTO.TCP, tcpPayload({ src: leaseIpBuf, dst: rx.ip.src, srcPort: seg.dstPort, dstPort: seg.srcPort, seq: 0,
            ack: seg.seq + seg.data.length + ((seg.flags & TCP_FLAG.SYN) ? 1 : 0), flags: TCP_FLAG.RST | TCP_FLAG.ACK }));
        }
        return;
      }
      if (rx.ip.proto === PROTO.ICMP && rx.ip.payload[0] === 8) ipOut(rx.srcMac, ipText(rx.ip.src), PROTO.ICMP, icmpEchoReply(rx.ip.payload));
    };

    /* ---------------- 关联：固件软 AP 的事实 → 这台手机此刻能不能用这条链路 ---------------- */
    const leave = () => {
      associated = false; leftAt = us(); lease = null; leaseIpBuf = null; dhcp = null; arpCache.clear(); arpWaits.clear(); client.clear();
    };
    const evaluate = () => {
      /* esp-emu 只有一个内建客户端：握手完成的站点就是它（MAC 由模拟器定） */
      const station = ap.stations[0] ?? null;
      const ok = powered && ap.active && ap.ssid === ssid && station !== null;
      if (ok && !associated) {
        associated = true; mac = station; macBuf = macBytes(station); joinedAt = us(); leftAt = null;
        io.emit('association', { associated: true, ssid, mac });
        dhcpStart();
      } else if (!ok && associated) {
        leave();
        io.emit('association', { associated: false, ssid, mac, reason: reason() });
      }
    };
    /* 没关联时的原因：都是可以核对的事实（固件交给驱动的 AP 凭据、握手结果），不是猜测 */
    const reason = () => {
      if (associated) return null;
      if (!powered) return 'powered-off';
      if (!ap.started || !ap.active) return 'no-ap';
      if (ap.ssid !== ssid) return 'ssid-mismatch';
      if (UNJOINABLE_AUTH.has(ap.auth)) return 'auth-unsupported';
      if (ap.auth !== 'open' && ap.password !== password) return 'wrong-password';
      return 'not-yet';
    };
    const link = io.softApPeer({ config: { ssid, password }, onFrame, onChange: (next) => { ap = next; evaluate(); } });

    return {
      state: () => ({
        ssid, mac, associated,
        association: { ap: ap.started ? { ssid: ap.ssid, auth: ap.auth, active: ap.active } : null, reason: reason(), joinedAt, leftAt },
        lease, dhcp: dhcpLog, arp: arpReplies, frames: { toFirmware, fromFirmware }, requests: client.state(),
      }),
      actions: {
        request: (args) => client.request(args, !associated ? { blocked: 'not-associated' } : !lease ? { blocked: 'no-lease' } : { ip: lease.server ?? lease.gateway, resolve }),
      },
      power: (on) => { powered = on; if (!on && associated) { leave(); io.emit('association', { associated: false, ssid, mac, reason: 'powered-off' }); } else evaluate(); },
    };
  },
};
