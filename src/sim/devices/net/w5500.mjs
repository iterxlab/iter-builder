/**
 * [INPUT]: 依赖 WIZnet《W5500 Datasheet》v1.0.9（§§2.2–2.3 SPI 3 字节控制帧 VDM/FDM、§3.1 通用寄存器块、§3.2 8 路 Socket 寄存器与收发环形缓冲、§5.2 TCP/UDP/MACRAW 状态机）；
 *          复用 ../define 的 int、oneOf、observe，./ethernet-lan 的虚拟局域网对端，./packets 的以太网/ARP/IPv4/ICMP/UDP/TCP 编解码，./tcp-sender 的 TCP 发送半边。
 * [OUTPUT]: 对外提供 w5500 设备定义（type: 'w5500', chips: ['W5500']，含默认导出）与 W5500 寄存器/状态/命令常量表。
 * [POS]: sim/devices/net 的 WIZnet W5500 硬连线 TCP/IP SPI 以太网控制器模型；兼容 Arduino Ethernet.h（W5100/W5500 驱动），
 *        将 8 路 Socket 的 TCP/UDP/MACRAW 收发经真实以太网帧接到 ./ethernet-lan 虚拟局域网（支持 DHCP/ARP/DNS/NTP/ICMP/HTTP/MQTT/TCP-Echo/UDP-Echo 与主动 request）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, observe, oneOf } from '../define.mjs';
import {
  checkEthernetLanParams, createEthernetLan, ETHERNET_HOST_MAC, ETHERNET_LAN_ACTIONS, ETHERNET_LAN_OBSERVATIONS,
  ETHERNET_LAN_PARAMS, ETHERNET_LAN_SET_PARAMS, ETHERNET_LAN_VALIDATE,
} from './ethernet-lan.mjs';
import {
  arpReply, ETH, icmpEchoReply, ipText, ipv4Frame, mssOption, parseFrame, parseTcp, parseUdp, PROTO, TCP_FLAG,
  tcpPayload, udpPayload,
} from './packets.mjs';
import { createTcpSender } from './tcp-sender.mjs';

const VERSION = 0x04;
const SOCKETS = 8;
const DEFAULT_MSS = 1460;
const FALLBACK_MAC = Buffer.from([0x02, 0x57, 0x55, 0x00, 0x00, 0x01]);
const BROADCAST_MAC = Buffer.alloc(6, 0xff);
const VALID_BUF_KB = new Set([0, 1, 2, 4, 8, 16]);

/* 通用寄存器偏移（BSB = 0） */
const CMN = Object.freeze({
  MR: 0x0000, GAR: 0x0001, SUBR: 0x0005, SHAR: 0x0009, SIPR: 0x000f,
  INTLEVEL: 0x0013, IR: 0x0015, IMR: 0x0016, SIR: 0x0017, SIMR: 0x0018,
  RTR: 0x0019, RCR: 0x001b, PTIMER: 0x001c, PMAGIC: 0x001d, PHAR: 0x001e,
  PSID: 0x0024, PMRU: 0x0026, UIPR: 0x0028, UPORTR: 0x002c, PHYCFGR: 0x002e, VERSIONR: 0x0039,
});

/* Socket n 寄存器偏移（BSB = 1 + 4*n） */
const SN = Object.freeze({
  MR: 0x0000, CR: 0x0001, IR: 0x0002, SR: 0x0003, PORT: 0x0004, DHAR: 0x0006,
  DIPR: 0x000c, DPORT: 0x0010, MSSR: 0x0012, TOS: 0x0015, TTL: 0x0016,
  RXBUF_SIZE: 0x001e, TXBUF_SIZE: 0x001f, TX_FSR: 0x0020, TX_RD: 0x0022,
  TX_WR: 0x0024, RX_RSR: 0x0026, RX_RD: 0x0028, RX_WR: 0x002a, IMR: 0x002c,
  FRAG: 0x002d, KPALVTR: 0x002f,
});

const MR_PROTO = Object.freeze({ CLOSED: 0x00, TCP: 0x01, UDP: 0x02, MACRAW: 0x04 });
const CR = Object.freeze({
  OPEN: 0x01, LISTEN: 0x02, CONNECT: 0x04, DISCON: 0x08, CLOSE: 0x10,
  SEND: 0x20, SEND_MAC: 0x21, SEND_KEEP: 0x22, RECV: 0x40,
});
const IR_BIT = Object.freeze({ CON: 0x01, DISCON: 0x02, RECV: 0x04, TIMEOUT: 0x08, SEND_OK: 0x10 });
const SR = Object.freeze({
  SOCK_CLOSED: 0x00, SOCK_INIT: 0x13, SOCK_LISTEN: 0x14, SOCK_SYNSENT: 0x15,
  SOCK_SYNRECV: 0x16, SOCK_ESTABLISHED: 0x17, SOCK_FIN_WAIT: 0x18, SOCK_CLOSING: 0x1a,
  SOCK_TIME_WAIT: 0x1b, SOCK_CLOSE_WAIT: 0x1c, SOCK_LAST_ACK: 0x1d, SOCK_UDP: 0x22, SOCK_MACRAW: 0x42,
});
const SR_NAME = Object.freeze(Object.fromEntries(Object.entries(SR).map(([k, v]) => [v, k])));
const MR_PB = 0x10;
const MR_RST = 0x80;
const SN_MR_BCASTB = 0x40;

export const W5500 = Object.freeze({ CMN, SN, MR_PROTO, CR, IR: IR_BIT, SR, VERSION });

const HEX2 = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const macText = (b) => `${HEX2[b[0]]}:${HEX2[b[1]]}:${HEX2[b[2]]}:${HEX2[b[3]]}:${HEX2[b[4]]}:${HEX2[b[5]]}`;
const isZero4 = (b) => (b[0] | b[1] | b[2] | b[3]) === 0;
const isZero6 = (b) => (b[0] | b[1] | b[2] | b[3] | b[4] | b[5]) === 0;
const sameIp4 = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
const sameMac6 = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && a[5] === b[5];
const isBroadcastIp = (b) => b[0] === 255 && b[1] === 255 && b[2] === 255 && b[3] === 255;

const W5500_OBSERVATIONS = [
  ...ETHERNET_LAN_OBSERVATIONS,
  ...observe({
    boolean: 'intLow',
    number: 'version phycfgr txPackets rxPackets txBytes rxBytes unmodeled',
    string: 'mac ip subnet gateway',
    array: 'sockets',
  }),
];

export const w5500 = {
  type: 'w5500',
  chips: ['W5500'],
  needs: ['spi'],
  pins: ['mosi', 'sck', 'cs'],
  optionalPins: ['miso', 'rst', 'int'],
  params: {
    ...ETHERNET_LAN_PARAMS,
    speed: oneOf(['100', '10'], '100'),
    duplex: oneOf(['full', 'half'], 'full'),
    connectTimeoutMs: int(0, 60_000, 0),
  },
  checkParams: checkEthernetLanParams,
  actions: ETHERNET_LAN_ACTIONS,
  setParams: ETHERNET_LAN_SET_PARAMS,
  validate: ETHERNET_LAN_VALIDATE,
  observations: W5500_OBSERVATIONS,
  create(io) {
    let link = io.params.link;
    const speed100 = io.params.speed === '100';
    const fullDuplex = io.params.duplex === 'full';
    const connectTimeoutOverrideMs = io.params.connectTimeoutMs;

    /* 通用寄存器状态 */
    let mr = 0x00;
    const gar = Buffer.alloc(4);
    const subr = Buffer.alloc(4);
    const shar = Buffer.alloc(6);
    const sipr = Buffer.alloc(4);
    let intLevel = 0x0000;
    let ir = 0x00;
    let imr = 0x00;
    let simr = 0x00;
    let rtr = 0x07d0;
    let rcr = 0x08;
    let ptimer = 0x28;
    let pmagic = 0x00;
    const phar = Buffer.alloc(6);
    let psid = 0x0000;
    let pmru = 0xffff;
    const uipr = Buffer.alloc(4);
    let uportr = 0x0000;
    let phyCtrl = 0xb8; // RST=1, OPMD=0, OPMDC=111 (All capable, Auto-neg)

    let txPackets = 0;
    let rxPackets = 0;
    let txBytes = 0;
    let rxBytes = 0;
    let unmodeled = 0;
    let nextLocalPort = 49152;
    let nextIss = 10000;

    /* SPI 3 字节控制帧状态 */
    let phase = 0;
    let addr = 0;
    let bsb = 0;
    let rw = 0;
    let remaining = Infinity;
    let badMode = false;
    let activeBuf = null;
    let activeMask = 0;

    const makeSocket = (index) => ({
      index,
      mr: 0x00,
      ir: 0x00,
      sr: SR.SOCK_CLOSED,
      imr: 0xff,
      port: 0x0000,
      dhar: Buffer.alloc(6, 0xff),
      dipr: Buffer.alloc(4),
      dport: 0x0000,
      mssr: 0x0000,
      tos: 0x00,
      ttl: 0x80,
      rxBufKb: 2,
      txBufKb: 2,
      rxBuf: new Uint8Array(2048),
      txBuf: new Uint8Array(2048),
      txRd: 0,
      txWr: 0,
      rxRd: 0,
      rxRdCommitted: 0,
      rxWr: 0,
      frag: 0x4000,
      kpalvtr: 0x00,
      tcp: null,
    });
    const sockets = Array.from({ length: SOCKETS }, (_, i) => makeSocket(i));

    const hasRst = io.has('rst');
    const hasInt = io.has('int');
    const isResetHeld = () => hasRst && io.level('rst') === 0;
    const phyPowerDown = () => (phyCtrl & 0x80) === 0 || ((phyCtrl & 0x40) !== 0 && ((phyCtrl >> 3) & 7) === 6);
    const effectiveLink = () => link && !phyPowerDown();

    function phycfgrValue() {
      if (!effectiveLink()) return phyCtrl & 0xf8;
      let spd = speed100;
      let dpx = fullDuplex;
      if (phyCtrl & 0x40) {
        const mode = (phyCtrl >> 3) & 7;
        if (mode === 0) { spd = false; dpx = false; }
        else if (mode === 1) { spd = false; dpx = true; }
        else if (mode === 2) { spd = true; dpx = false; }
        else if (mode === 3) { spd = true; dpx = true; }
      }
      return (phyCtrl & 0xf8) | (dpx ? 0x04 : 0) | (spd ? 0x02 : 0) | 0x01;
    }

    const computeSir = () => {
      let mask = 0;
      for (let i = 0; i < SOCKETS; i++) {
        const s = sockets[i];
        if (s.ir & s.imr & 0x1f) mask |= 1 << i;
      }
      return mask;
    };
    const isIntLow = () => Boolean((ir & imr & 0xf0) || (computeSir() & simr));
    const updateInt = () => { if (hasInt) io.drive('int', isIntLow() ? 0 : 1); };
    const setSocketIr = (s, bit) => { s.ir |= bit; updateInt(); io.mark(); };

    const effectiveMac = () => (isZero6(shar) ? FALLBACK_MAC : shar);
    const rxUsed = (s) => (s.rxWr - s.rxRdCommitted) & 0xffff;
    const rxFree = (s) => Math.max(0, s.rxBuf.length - rxUsed(s));
    const txUsed = (s) => (s.txWr - s.txRd) & 0xffff;
    const txFree = (s) => Math.max(0, s.txBuf.length - txUsed(s));
    const effectiveMss = (s) => (s.mssr > 0 && s.mssr <= DEFAULT_MSS ? s.mssr : DEFAULT_MSS);

    function appendRx(s, bytes) {
      const cap = s.rxBuf.length;
      if (cap === 0 || bytes.length === 0) return 0;
      const room = rxFree(s);
      const count = Math.min(bytes.length, room);
      if (count <= 0) return 0;
      const start = s.rxWr & (cap - 1);
      const first = Math.min(count, cap - start);
      s.rxBuf.set(bytes.subarray(0, first), start);
      if (first < count) s.rxBuf.set(bytes.subarray(first, count), 0);
      s.rxWr = (s.rxWr + count) & 0xffff;
      return count;
    }

    function clearSocketTcp(s) {
      if (!s.tcp) return;
      s.tcp.synTimer?.();
      s.tcp.tx?.stop();
      s.tcp = null;
    }

    function sendTcpSegment(s, flags, data, seq, extra = {}) {
      const t = s.tcp;
      if (!t || !effectiveLink()) return;
      const payload = tcpPayload({
        src: sipr, dst: t.peerIp, srcPort: t.localPort, dstPort: t.peerPort,
        seq: seq ?? (t.tx ? t.tx.nxt() : t.iss), ack: t.rcvNxt, flags, data,
        window: rxFree(s), ...extra,
      });
      lan.fromDevice(ipv4Frame({
        dstMac: t.peerMac, srcMac: effectiveMac(), src: sipr, dst: t.peerIp, proto: PROTO.TCP, payload,
      }));
    }

    function sendRst(rx, seg) {
      const hasAck = seg.flags & TCP_FLAG.ACK;
      const len = seg.data.length + (seg.flags & TCP_FLAG.SYN ? 1 : 0) + (seg.flags & TCP_FLAG.FIN ? 1 : 0);
      const payload = tcpPayload({
        src: Buffer.from(rx.ip.dst), dst: Buffer.from(rx.ip.src),
        srcPort: seg.dstPort, dstPort: seg.srcPort,
        seq: hasAck ? seg.ack : 0, ack: (seg.seq + len) >>> 0,
        flags: TCP_FLAG.RST | (hasAck ? 0 : TCP_FLAG.ACK), window: 0,
      });
      lan.fromDevice(ipv4Frame({
        dstMac: Buffer.from(rx.srcMac), srcMac: effectiveMac(), src: Buffer.from(rx.ip.dst), dst: Buffer.from(rx.ip.src), proto: PROTO.TCP, payload,
      }));
    }

    function establishSocketTcp(s, ack, wnd, peerMss) {
      const t = s.tcp;
      t.synTimer?.();
      t.synTimer = null;
      t.state = 'established';
      t.tx = createTcpSender({
        start: ack, wnd, mss: Math.min(peerMss, effectiveMss(s)), after: lan.after,
        transmit: (flags, seq, data) => { if (s.tcp === t) sendTcpSegment(s, flags, data, seq); },
      });
      s.sr = SR.SOCK_ESTABLISHED;
      setSocketIr(s, IR_BIT.CON);
    }

    function onSocketTcp(s, rx, seg, tcpBytes) {
      const t = s.tcp;
      if (!t) return;
      if (seg.flags & TCP_FLAG.RST) {
        clearSocketTcp(s);
        s.sr = SR.SOCK_CLOSED;
        setSocketIr(s, IR_BIT.DISCON);
        return;
      }
      if (t.state === 'syn-sent') {
        if ((seg.flags & (TCP_FLAG.SYN | TCP_FLAG.ACK)) !== (TCP_FLAG.SYN | TCP_FLAG.ACK) || seg.ack !== ((t.iss + 1) >>> 0)) return;
        t.peerMac = Buffer.from(rx.srcMac);
        t.peerMac.copy(s.dhar);
        t.rcvNxt = (seg.seq + 1) >>> 0;
        establishSocketTcp(s, seg.ack, tcpBytes.readUInt16BE(14), mssOption(tcpBytes) ?? 536);
        sendTcpSegment(s, TCP_FLAG.ACK);
        return;
      }
      if (t.state === 'syn-received') {
        if (!(seg.flags & TCP_FLAG.ACK) || seg.ack !== ((t.iss + 1) >>> 0)) return;
        establishSocketTcp(s, seg.ack, tcpBytes.readUInt16BE(14), t.peerMss);
      }
      if (seg.flags & TCP_FLAG.ACK) t.tx?.onAck(seg.ack, tcpBytes.readUInt16BE(14));
      let accepted = 0;
      if (seg.data.length && seg.seq === t.rcvNxt && !t.peerFin) {
        accepted = appendRx(s, seg.data);
        if (accepted > 0) {
          t.rcvNxt = (t.rcvNxt + accepted) >>> 0;
          rxBytes += accepted;
          rxPackets++;
          setSocketIr(s, IR_BIT.RECV);
        }
      }
      const fin = Boolean(seg.flags & TCP_FLAG.FIN) && ((seg.seq + seg.data.length) >>> 0) === t.rcvNxt && !t.peerFin;
      if (fin) {
        t.peerFin = true;
        t.rcvNxt = (t.rcvNxt + 1) >>> 0;
      }
      t.tx?.pump();
      if (seg.data.length || fin) sendTcpSegment(s, TCP_FLAG.ACK);
      if (fin) {
        if (t.localFin) {
          if (t.tx?.done()) { clearSocketTcp(s); s.sr = SR.SOCK_CLOSED; setSocketIr(s, IR_BIT.DISCON); }
          else s.sr = SR.SOCK_CLOSING;
        } else {
          s.sr = SR.SOCK_CLOSE_WAIT;
          setSocketIr(s, IR_BIT.DISCON);
        }
        return;
      }
      if (t.localFin && t.peerFin && t.tx?.done()) {
        clearSocketTcp(s);
        s.sr = SR.SOCK_CLOSED;
        setSocketIr(s, IR_BIT.DISCON);
      }
    }

    function onLanFrame(frame) {
      if (!effectiveLink() || isResetHeld() || frame.length < 14) return;
      /* Socket 0 MACRAW 接收 */
      if (sockets[0].sr === SR.SOCK_MACRAW) {
        const len = frame.length + 2;
        if (len <= rxFree(sockets[0])) {
          const pkt = Buffer.allocUnsafe(len);
          pkt.writeUInt16BE(len, 0);
          frame.copy(pkt, 2);
          appendRx(sockets[0], pkt);
          rxBytes += frame.length;
          rxPackets++;
          setSocketIr(sockets[0], IR_BIT.RECV);
        }
      }
      const rx = parseFrame(frame);
      if (rx.type === ETH.ARP) {
        if (frame.length >= 42 && rx.arp.op === 1 && !isZero4(sipr) && sameIp4(rx.arp.targetIp, sipr)) {
          lan.fromDevice(arpReply(rx.arp, frame, effectiveMac()));
        }
        return;
      }
      if (!rx.ip) return;
      const isBcast = isBroadcastIp(rx.ip.dst);
      if (!sameIp4(rx.ip.dst, sipr) && !isBcast) {
        if (!isZero4(sipr)) return;
        const myMac = effectiveMac();
        if (!sameMac6(rx.dstMac, myMac) && !sameMac6(rx.dstMac, BROADCAST_MAC)) return;
      }

      if (rx.ip.proto === PROTO.ICMP) {
        if (rx.ip.payload.length >= 8 && rx.ip.payload[0] === 8 && !(mr & MR_PB)) {
          lan.fromDevice(ipv4Frame({
            dstMac: Buffer.from(rx.srcMac), srcMac: effectiveMac(), src: Buffer.from(rx.ip.dst), dst: Buffer.from(rx.ip.src),
            proto: PROTO.ICMP, payload: icmpEchoReply(rx.ip.payload),
          }));
        }
        return;
      }
      if (rx.ip.proto === PROTO.UDP) {
        if (rx.ip.payload.length < 8) return;
        const dgram = parseUdp(rx.ip.payload);
        for (let i = 0; i < SOCKETS; i++) {
          const s = sockets[i];
          if (s.sr !== SR.SOCK_UDP || s.port !== dgram.dstPort) continue;
          if (isBcast && (s.mr & SN_MR_BCASTB)) continue;
          const total = 8 + dgram.data.length;
          if (total > rxFree(s)) continue;
          const pkt = Buffer.allocUnsafe(total);
          rx.ip.src.copy(pkt, 0, 0, 4);
          pkt.writeUInt16BE(dgram.srcPort, 4);
          pkt.writeUInt16BE(dgram.data.length, 6);
          dgram.data.copy(pkt, 8);
          appendRx(s, pkt);
          rxBytes += dgram.data.length;
          rxPackets++;
          setSocketIr(s, IR_BIT.RECV);
        }
        return;
      }
      if (rx.ip.proto === PROTO.TCP) {
        if (rx.ip.payload.length < 20) return;
        const seg = parseTcp(rx.ip.payload);
        const srcIp = rx.ip.src;
        let matched = null;
        for (let i = 0; i < SOCKETS; i++) {
          const s = sockets[i];
          const t = s.tcp;
          if (t && t.localPort === seg.dstPort && t.peerPort === seg.srcPort && sameIp4(t.peerIp, srcIp)) { matched = s; break; }
        }
        if (matched) { onSocketTcp(matched, rx, seg, rx.ip.payload); return; }
        if ((seg.flags & (TCP_FLAG.SYN | TCP_FLAG.ACK | TCP_FLAG.RST)) === TCP_FLAG.SYN) {
          let listener = null;
          for (let i = 0; i < SOCKETS; i++) {
            const s = sockets[i];
            if (s.sr === SR.SOCK_LISTEN && s.port === seg.dstPort) { listener = s; break; }
          }
          if (listener) {
            srcIp.copy(listener.dipr);
            listener.dport = seg.srcPort;
            rx.srcMac.copy(listener.dhar);
            const iss = (nextIss += 1000) >>> 0;
            listener.tcp = {
              peerIp: Buffer.from(srcIp), peerPort: seg.srcPort, localPort: seg.dstPort,
              peerMac: Buffer.from(rx.srcMac), iss, rcvNxt: (seg.seq + 1) >>> 0,
              peerMss: mssOption(rx.ip.payload) ?? 536, tx: null, state: 'syn-received',
              peerFin: false, localFin: false, synTimer: null,
            };
            listener.sr = SR.SOCK_SYNRECV;
            sendTcpSegment(listener, TCP_FLAG.SYN | TCP_FLAG.ACK, undefined, iss, { mss: effectiveMss(listener) });
            return;
          }
        }
        if (!(seg.flags & TCP_FLAG.RST)) sendRst(rx, seg);
      }
    }

    const lan = createEthernetLan({ io, toDevice: onLanFrame, getLink: effectiveLink });

    function execSocketCmd(s, cmd) {
      if (cmd === 0) return;
      switch (cmd) {
        case CR.OPEN: {
          clearSocketTcp(s);
          s.txRd = s.txWr = s.rxRd = s.rxRdCommitted = s.rxWr = 0;
          const proto = s.mr & 0x0f;
          if (proto === MR_PROTO.TCP) s.sr = SR.SOCK_INIT;
          else if (proto === MR_PROTO.UDP) s.sr = SR.SOCK_UDP;
          else if (proto === MR_PROTO.MACRAW && s.index === 0) s.sr = SR.SOCK_MACRAW;
          else if (proto === MR_PROTO.CLOSED) s.sr = SR.SOCK_CLOSED;
          else unmodeled++;
          if (!isZero4(sipr)) lan.announceStation(effectiveMac(), ipText(sipr));
          io.mark();
          return;
        }
        case CR.LISTEN: {
          if (s.sr === SR.SOCK_INIT && (s.mr & 0x0f) === MR_PROTO.TCP) {
            s.sr = SR.SOCK_LISTEN;
            if (!isZero4(sipr)) lan.announceStation(effectiveMac(), ipText(sipr));
            io.mark();
          }
          return;
        }
        case CR.CONNECT: {
          if (s.sr !== SR.SOCK_INIT || (s.mr & 0x0f) !== MR_PROTO.TCP) return;
          if (s.port === 0) {
            s.port = nextLocalPort;
            nextLocalPort = nextLocalPort >= 65535 ? 49152 : nextLocalPort + 1;
          }
          const iss = (nextIss += 1000) >>> 0;
          s.sr = SR.SOCK_SYNSENT;
          const timeoutUs = connectTimeoutOverrideMs > 0 ? connectTimeoutOverrideMs * 1000 : Math.max(1000, rtr * 100 * (rcr + 1));
          const t = {
            peerIp: Buffer.from(s.dipr), peerPort: s.dport, localPort: s.port,
            peerMac: Buffer.from(ETHERNET_HOST_MAC), iss, rcvNxt: 0,
            peerMss: 536, tx: null, state: 'syn-sent', peerFin: false, localFin: false, synTimer: null,
          };
          s.tcp = t;
          t.synTimer = lan.after(timeoutUs, () => {
            if (s.tcp !== t || t.state !== 'syn-sent') return;
            clearSocketTcp(s);
            s.sr = SR.SOCK_CLOSED;
            setSocketIr(s, IR_BIT.TIMEOUT);
          });
          lan.batch(() => sendTcpSegment(s, TCP_FLAG.SYN, undefined, iss, { mss: effectiveMss(s) }));
          io.mark();
          return;
        }
        case CR.DISCON: {
          if (s.sr !== SR.SOCK_ESTABLISHED && s.sr !== SR.SOCK_CLOSE_WAIT) return;
          if (!s.tcp || !effectiveLink()) {
            clearSocketTcp(s);
            s.sr = SR.SOCK_CLOSED;
            setSocketIr(s, IR_BIT.DISCON);
            return;
          }
          s.tcp.localFin = true;
          s.sr = s.sr === SR.SOCK_CLOSE_WAIT ? SR.SOCK_LAST_ACK : SR.SOCK_FIN_WAIT;
          lan.batch(() => s.tcp?.tx?.close());
          io.mark();
          return;
        }
        case CR.CLOSE: {
          if (s.tcp && effectiveLink() && (s.tcp.state === 'established' || s.tcp.state === 'syn-sent')) {
            lan.batch(() => sendTcpSegment(s, TCP_FLAG.RST | TCP_FLAG.ACK));
          }
          clearSocketTcp(s);
          s.sr = SR.SOCK_CLOSED;
          io.mark();
          return;
        }
        case CR.SEND:
        case CR.SEND_MAC: {
          const len = txUsed(s);
          const cap = s.txBuf.length;
          const payload = cap > 0 ? Buffer.allocUnsafe(len) : Buffer.alloc(len);
          if (cap > 0 && len > 0) {
            const start = s.txRd & (cap - 1);
            const first = Math.min(len, cap - start);
            payload.set(s.txBuf.subarray(start, start + first), 0);
            if (first < len) {
              let off = first;
              while (off < len) {
                const chunk = Math.min(len - off, cap);
                payload.set(s.txBuf.subarray(0, chunk), off);
                off += chunk;
              }
            }
          }
          s.txRd = s.txWr;
          if (s.sr === SR.SOCK_ESTABLISHED || s.sr === SR.SOCK_CLOSE_WAIT) {
            txBytes += len;
            txPackets++;
            setSocketIr(s, IR_BIT.SEND_OK);
            if (len > 0 && s.tcp?.tx) lan.batch(() => s.tcp?.tx?.write(payload));
          } else if (s.sr === SR.SOCK_UDP) {
            txBytes += len;
            txPackets++;
            setSocketIr(s, IR_BIT.SEND_OK);
            const dstMac = isBroadcastIp(s.dipr) ? BROADCAST_MAC : ETHERNET_HOST_MAC;
            const frame = ipv4Frame({
              dstMac, srcMac: effectiveMac(), src: sipr, dst: s.dipr, proto: PROTO.UDP,
              payload: udpPayload({ src: sipr, dst: s.dipr, srcPort: s.port, dstPort: s.dport, data: payload }),
            });
            lan.fromDevice(frame);
          } else if (s.sr === SR.SOCK_MACRAW) {
            txBytes += len;
            txPackets++;
            setSocketIr(s, IR_BIT.SEND_OK);
            if (len > 0) lan.fromDevice(payload);
          }
          return;
        }
        case CR.SEND_KEEP: {
          if (s.sr === SR.SOCK_ESTABLISHED && s.tcp) io.mark();
          return;
        }
        case CR.RECV: {
          const prevFree = rxFree(s);
          s.rxRdCommitted = s.rxRd;
          const nextFree = rxFree(s);
          if (s.sr === SR.SOCK_ESTABLISHED && s.tcp && nextFree > prevFree) {
            lan.batch(() => sendTcpSegment(s, TCP_FLAG.ACK));
          }
          io.mark();
          return;
        }
        default:
          unmodeled++;
      }
    }

    function readCommon(a, track = false) {
      switch (a) {
        case CMN.MR: return mr;
        case 0x0001: case 0x0002: case 0x0003: case 0x0004: return gar[a - 0x0001];
        case 0x0005: case 0x0006: case 0x0007: case 0x0008: return subr[a - 0x0005];
        case 0x0009: case 0x000a: case 0x000b: case 0x000c: case 0x000d: case 0x000e: return shar[a - 0x0009];
        case 0x000f: case 0x0010: case 0x0011: case 0x0012: return sipr[a - 0x000f];
        case CMN.INTLEVEL: return (intLevel >> 8) & 0xff;
        case CMN.INTLEVEL + 1: return intLevel & 0xff;
        case CMN.IR: return ir;
        case CMN.IMR: return imr;
        case CMN.SIR: return computeSir();
        case CMN.SIMR: return simr;
        case CMN.RTR: return (rtr >> 8) & 0xff;
        case CMN.RTR + 1: return rtr & 0xff;
        case CMN.RCR: return rcr;
        case CMN.PTIMER: return ptimer;
        case CMN.PMAGIC: return pmagic;
        case 0x001e: case 0x001f: case 0x0020: case 0x0021: case 0x0022: case 0x0023: return phar[a - 0x001e];
        case CMN.PSID: return (psid >> 8) & 0xff;
        case CMN.PSID + 1: return psid & 0xff;
        case CMN.PMRU: return (pmru >> 8) & 0xff;
        case CMN.PMRU + 1: return pmru & 0xff;
        case 0x0028: case 0x0029: case 0x002a: case 0x002b: return uipr[a - 0x0028];
        case CMN.UPORTR: return (uportr >> 8) & 0xff;
        case CMN.UPORTR + 1: return uportr & 0xff;
        case CMN.PHYCFGR: return phycfgrValue();
        case CMN.VERSIONR: return VERSION;
        default: if (track && a > CMN.VERSIONR) unmodeled++; return 0x00;
      }
    }

    function writeCommon(a, val) {
      switch (a) {
        case CMN.MR:
          if (val & MR_RST) { resetChip(); return; }
          mr = val & 0x3a;
          return;
        case 0x0001: case 0x0002: case 0x0003: case 0x0004: gar[a - 0x0001] = val; return;
        case 0x0005: case 0x0006: case 0x0007: case 0x0008: subr[a - 0x0005] = val; return;
        case 0x0009: case 0x000a: case 0x000b: case 0x000c: case 0x000d: case 0x000e:
          shar[a - 0x0009] = val;
          if (!isZero4(sipr) && !isZero6(shar)) lan.announceStation(shar, ipText(sipr));
          return;
        case 0x000f: case 0x0010: case 0x0011: case 0x0012:
          sipr[a - 0x000f] = val;
          if (!isZero4(sipr)) lan.announceStation(effectiveMac(), ipText(sipr));
          return;
        case CMN.INTLEVEL: intLevel = (val << 8) | (intLevel & 0xff); return;
        case CMN.INTLEVEL + 1: intLevel = (intLevel & 0xff00) | val; return;
        case CMN.IR: ir &= ~(val & 0xf0); updateInt(); return;
        case CMN.IMR: imr = val & 0xf0; updateInt(); return;
        case CMN.SIMR: simr = val; updateInt(); return;
        case CMN.RTR: rtr = (val << 8) | (rtr & 0xff); return;
        case CMN.RTR + 1: rtr = (rtr & 0xff00) | val; return;
        case CMN.RCR: rcr = val; return;
        case CMN.PTIMER: ptimer = val; return;
        case CMN.PMAGIC: pmagic = val; return;
        case 0x001e: case 0x001f: case 0x0020: case 0x0021: case 0x0022: case 0x0023: phar[a - 0x001e] = val; return;
        case CMN.PSID: psid = (val << 8) | (psid & 0xff); return;
        case CMN.PSID + 1: psid = (psid & 0xff00) | val; return;
        case CMN.PMRU: pmru = (val << 8) | (pmru & 0xff); return;
        case CMN.PMRU + 1: pmru = (pmru & 0xff00) | val; return;
        case CMN.PHYCFGR: {
          const wasUp = effectiveLink();
          phyCtrl = val & 0xf8;
          if (wasUp && !effectiveLink()) lan.dropAll('link-down');
          io.mark();
          return;
        }
        default: if (a > CMN.VERSIONR) unmodeled++;
      }
    }

    function readSocketReg(s, a, track = false) {
      switch (a) {
        case SN.MR: return s.mr;
        case SN.CR: return 0x00;
        case SN.IR: return s.ir;
        case SN.SR: return s.sr;
        case SN.PORT: return (s.port >> 8) & 0xff;
        case SN.PORT + 1: return s.port & 0xff;
        case 0x0006: case 0x0007: case 0x0008: case 0x0009: case 0x000a: case 0x000b: return s.dhar[a - 0x0006];
        case 0x000c: case 0x000d: case 0x000e: case 0x000f: return s.dipr[a - 0x000c];
        case SN.DPORT: return (s.dport >> 8) & 0xff;
        case SN.DPORT + 1: return s.dport & 0xff;
        case SN.MSSR: return (s.mssr >> 8) & 0xff;
        case SN.MSSR + 1: return s.mssr & 0xff;
        case SN.TOS: return s.tos;
        case SN.TTL: return s.ttl;
        case SN.RXBUF_SIZE: return s.rxBufKb;
        case SN.TXBUF_SIZE: return s.txBufKb;
        case SN.TX_FSR: return (txFree(s) >> 8) & 0xff;
        case SN.TX_FSR + 1: return txFree(s) & 0xff;
        case SN.TX_RD: return (s.txRd >> 8) & 0xff;
        case SN.TX_RD + 1: return s.txRd & 0xff;
        case SN.TX_WR: return (s.txWr >> 8) & 0xff;
        case SN.TX_WR + 1: return s.txWr & 0xff;
        case SN.RX_RSR: return (rxUsed(s) >> 8) & 0xff;
        case SN.RX_RSR + 1: return rxUsed(s) & 0xff;
        case SN.RX_RD: return (s.rxRd >> 8) & 0xff;
        case SN.RX_RD + 1: return s.rxRd & 0xff;
        case SN.RX_WR: return (s.rxWr >> 8) & 0xff;
        case SN.RX_WR + 1: return s.rxWr & 0xff;
        case SN.IMR: return s.imr;
        case SN.FRAG: return (s.frag >> 8) & 0xff;
        case SN.FRAG + 1: return s.frag & 0xff;
        case SN.KPALVTR: return s.kpalvtr;
        default: if (track && a > SN.KPALVTR) unmodeled++; return 0x00;
      }
    }

    function writeSocketReg(s, a, val) {
      switch (a) {
        case SN.MR: s.mr = val; return;
        case SN.CR: execSocketCmd(s, val); return;
        case SN.IR: s.ir &= ~(val & 0x1f); updateInt(); return;
        case SN.PORT: s.port = (val << 8) | (s.port & 0xff); return;
        case SN.PORT + 1: s.port = (s.port & 0xff00) | val; return;
        case 0x0006: case 0x0007: case 0x0008: case 0x0009: case 0x000a: case 0x000b: s.dhar[a - 0x0006] = val; return;
        case 0x000c: case 0x000d: case 0x000e: case 0x000f: s.dipr[a - 0x000c] = val; return;
        case SN.DPORT: s.dport = (val << 8) | (s.dport & 0xff); return;
        case SN.DPORT + 1: s.dport = (s.dport & 0xff00) | val; return;
        case SN.MSSR: s.mssr = (val << 8) | (s.mssr & 0xff); return;
        case SN.MSSR + 1: s.mssr = (s.mssr & 0xff00) | val; return;
        case SN.TOS: s.tos = val; return;
        case SN.TTL: s.ttl = val; return;
        case SN.RXBUF_SIZE:
          if (VALID_BUF_KB.has(val)) {
            s.rxBufKb = val;
            s.rxBuf = new Uint8Array(val * 1024);
            s.rxRd = s.rxRdCommitted = s.rxWr = 0;
          } else unmodeled++;
          return;
        case SN.TXBUF_SIZE:
          if (VALID_BUF_KB.has(val)) {
            s.txBufKb = val;
            s.txBuf = new Uint8Array(val * 1024);
            s.txRd = s.txWr = 0;
          } else unmodeled++;
          return;
        case SN.TX_WR: s.txWr = (val << 8) | (s.txWr & 0xff); return;
        case SN.TX_WR + 1: s.txWr = (s.txWr & 0xff00) | val; return;
        case SN.RX_RD: s.rxRd = (val << 8) | (s.rxRd & 0xff); return;
        case SN.RX_RD + 1: s.rxRd = (s.rxRd & 0xff00) | val; return;
        case SN.IMR: s.imr = val; updateInt(); return;
        case SN.FRAG: s.frag = (val << 8) | (s.frag & 0xff); return;
        case SN.FRAG + 1: s.frag = (s.frag & 0xff00) | val; return;
        case SN.KPALVTR: s.kpalvtr = val; return;
        default: if (a > SN.KPALVTR) unmodeled++;
      }
    }

    function readBlock(block, a, trackUnmodeled = false) {
      if (block === 0) return readCommon(a, trackUnmodeled);
      if ((block & 3) === 0) { if (trackUnmodeled) unmodeled++; return 0x00; }
      const s = sockets[(block - 1) >> 2];
      const kind = (block - 1) & 3;
      if (kind === 0) return readSocketReg(s, a, trackUnmodeled);
      if (kind === 1) return s.txBuf.length ? s.txBuf[a & (s.txBuf.length - 1)] : 0x00;
      return s.rxBuf.length ? s.rxBuf[a & (s.rxBuf.length - 1)] : 0x00;
    }

    function writeBlock(block, a, val) {
      if (block === 0) { writeCommon(a, val); return; }
      if ((block & 3) === 0) { unmodeled++; return; }
      const s = sockets[(block - 1) >> 2];
      const kind = (block - 1) & 3;
      if (kind === 0) writeSocketReg(s, a, val);
      else if (kind === 1 && s.txBuf.length) s.txBuf[a & (s.txBuf.length - 1)] = val;
      else if (kind === 2 && s.rxBuf.length) s.rxBuf[a & (s.rxBuf.length - 1)] = val;
    }

    function resetChip() {
      mr = 0x00;
      gar.fill(0); subr.fill(0); shar.fill(0); sipr.fill(0);
      intLevel = 0; ir = 0; imr = 0; simr = 0;
      rtr = 0x07d0; rcr = 0x08; ptimer = 0x28; pmagic = 0;
      phar.fill(0); psid = 0; pmru = 0xffff; uipr.fill(0); uportr = 0;
      phyCtrl = 0xb8;
      for (let i = 0; i < SOCKETS; i++) {
        clearSocketTcp(sockets[i]);
        sockets[i] = makeSocket(i);
      }
      activeBuf = null;
      lan.dropAll('chip-reset');
      lan.resetStation();
      updateInt();
      io.mark();
    }

    function next() {
      if (isResetHeld() || badMode) return undefined;
      if (phase === 0) return 0x00;
      if (phase === 1) return 0x01;
      if (phase === 2) return 0x02;
      if (rw === 1) return 0x03;
      if (activeBuf !== null) return activeBuf[addr & activeMask];
      return readBlock(bsb, addr, false);
    }

    io.spi({
      clock: { cpol: 'auto', cpha: 'cpol' },
      next,
      select(on) {
        phase = 0; addr = 0; bsb = 0; rw = 0; remaining = Infinity; badMode = false; activeBuf = null;
        if (!on) io.mark();
      },
      byte(value, mode) {
        if (hasRst && io.level('rst') === 0) return undefined;
        if (badMode) return 0xff;
        if (phase === 3) {
          if (value === null) return rw === 1 ? 0x03 : (activeBuf !== null ? activeBuf[addr & activeMask] : readBlock(bsb, addr, false));
          let out;
          if (activeBuf !== null) {
            if (rw === 1) { activeBuf[addr & activeMask] = value; out = 0x03; }
            else { out = activeBuf[addr & activeMask]; }
          } else if (rw === 1) {
            writeBlock(bsb, addr, value);
            out = 0x03;
          } else {
            out = readBlock(bsb, addr, true);
          }
          addr = (addr + 1) & 0xffff;
          if (--remaining === 0) { phase = 0; addr = 0; activeBuf = null; }
          return out;
        }
        if (phase === 0 && mode != null && mode !== 0 && mode !== 3) {
          unmodeled++;
          badMode = true;
          return 0xff;
        }
        const out = phase;
        if (value === null) return out;
        if (phase === 0) {
          addr = (value & 0xff) << 8;
          phase = 1;
        } else if (phase === 1) {
          addr |= value & 0xff;
          phase = 2;
        } else {
          bsb = (value >> 3) & 0x1f;
          rw = (value >> 2) & 0x01;
          const om = value & 0x03;
          remaining = om === 0 ? Infinity : 1 << (om - 1);
          activeBuf = null;
          if (bsb > 0 && (bsb & 3) !== 0) {
            const kind = (bsb - 1) & 3;
            if (kind === 1 || kind === 2) {
              const s = sockets[(bsb - 1) >> 2];
              const buf = kind === 1 ? s.txBuf : s.rxBuf;
              if (buf.length > 0) { activeBuf = buf; activeMask = buf.length - 1; }
            }
          }
          phase = 3;
        }
        return out;
      },
    });

    if (io.has('rst')) {
      io.onPin('rst', (level) => {
        if (level === 0) resetChip();
      });
    }
    updateInt();

    return {
      power(on) {
        if (!on) {
          for (const s of sockets) clearSocketTcp(s);
          lan.dropAll('lan-down');
          lan.resetStation();
          phase = 0; badMode = false; activeBuf = null;
        } else {
          resetChip();
        }
      },
      actions: {
        set(args) {
          if (args.link !== undefined) {
            const prev = effectiveLink();
            link = args.link;
            if (prev && !effectiveLink()) {
              for (const s of sockets) clearSocketTcp(s);
              lan.dropAll('link-down');
            }
            io.mark();
          }
        },
        request: (args) => lan.request(args),
        'mqtt-publish': (args) => lan.mqttPublish(args),
        'mqtt-disconnect': (args) => lan.mqttDisconnect(args),
      },
      state: () => ({
        ...lan.state(),
        link: effectiveLink(),
        version: VERSION,
        phycfgr: phycfgrValue(),
        mac: macText(shar),
        ip: ipText(sipr),
        subnet: ipText(subr),
        gateway: ipText(gar),
        intLow: isIntLow(),
        txPackets,
        rxPackets,
        txBytes,
        rxBytes,
        sockets: sockets.map((s) => ({
          index: s.index,
          mode: s.mr & 0x0f,
          status: SR_NAME[s.sr] ?? `0x${s.sr.toString(16)}`,
          statusCode: s.sr,
          port: s.port,
          destIp: ipText(s.dipr),
          destPort: s.dport,
          txFree: txFree(s),
          rxReceived: rxUsed(s),
          ir: s.ir,
        })),
        unmodeled,
      }),
    };
  },
};

export default w5500;
