/**
 * [INPUT]: 依赖 ../devices/net/packets 的以太网/IPv4/UDP 编解码、../devices/net/dhcp 的 DHCP 常量与 parseDhcp、../world/wifi-air 的 MODULE_LEASE。
 * [OUTPUT]: 对外提供 createEsp8266WifiBridge({port, notifyGuest, nowUs})，在受控虚拟时钟下桥接 ESP8266 STA（接 wifi-ap + 内建 RFC 2131 DHCP 服务器）与 SoftAP（接 port.softAp / wifi-client）。
 * [POS]: sim/esp8266 的虚拟 Wi-Fi 空口与 DHCP 桥；STA 凭据校验规则与 wifi-air 一致（SSID、口令、wpa3-sae 拒绝），固件跑真实 lwIP2 DHCP/ARP/DNS/NTP/TCP/HTTP/MQTT 协议栈。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { DHCP, DHCP_CLIENT_PORT, DHCP_SERVER_PORT, parseDhcp } from '../devices/net/dhcp.mjs';
import { ETH, ipBytes, ipv4Frame, parseFrame, parseUdp, PROTO, udpPayload } from '../devices/net/packets.mjs';
import { MODULE_LEASE } from '../world/wifi-air.mjs';

const AP_MAC = Buffer.from([0x02, 0x69, 0x74, 0x65, 0x72, 0x62]);
const CLIENT_MAC_BYTES = Buffer.from([0x02, 0x69, 0x74, 0x65, 0x72, 0x63]);
const CLIENT_MAC_TEXT = '02:69:74:65:72:63';
const BROADCAST_MAC = Buffer.alloc(6, 0xff);
const ALL_IP = ipBytes('255.255.255.255');
const DHCP_MAGIC = 0x63825363;

/* NonOS SDK station_status_t 与 REASON_*（user_interface.h） */
const STA_STATUS = { IDLE: 0, CONNECTING: 1, WRONG_PASSWORD: 2, NO_AP_FOUND: 3, CONNECT_FAIL: 4, GOT_IP: 5 };
const REASON = { ASSOC_LEAVE: 8, NO_AP_FOUND: 201, AUTH_FAIL: 202 };

/* 传给 esp8266_shim.cpp iterb_net_poll 的主机事件类型 */
export const HOST_WIFI_EVT = Object.freeze({ NONE: 0, STA_CONN: 1, STA_DISCONN: 2, AP_JOINED: 3, AP_LEFT: 4 });

/* NonOS SDK AUTH_MODE 枚举（user_interface.h）：0=open, 1=wep, 2=wpa-psk, 3=wpa2-psk, 4=wpa-wpa2-psk */
const NONOS_AUTH_NAMES = ['open', 'wep', 'wpa-psk', 'wpa2-psk', 'wpa-wpa2-psk'];
const authCodeForRadio = (nonosAuth) => (nonosAuth >= 0 && nonosAuth < NONOS_AUTH_NAMES.length ? nonosAuth : 3);

function encodeRadioCredential(iface, auth, ssid, password, unchanged = 0) {
  const sb = Buffer.from(ssid, 'utf8').subarray(0, 32);
  const pb = Buffer.from(password, 'utf8').subarray(0, 64);
  const out = Buffer.allocUnsafe(1 + 4 + sb.length + pb.length + 1);
  out[0] = 0; // KIND.CREDENTIALS
  out[1] = iface;
  out[2] = authCodeForRadio(auth);
  out[3] = sb.length;
  sb.copy(out, 4);
  const at = 4 + sb.length;
  out[at] = pb.length;
  pb.copy(out, at + 1);
  out[at + 1 + pb.length] = unchanged;
  return out;
}

function encodeRadioSimple(kind, payload = []) {
  return Buffer.from([kind, ...payload]);
}

function dhcpReplyFrame({ req, msgType, yiaddr, serverIp, netmask, router, dns }) {
  const yi = ipBytes(yiaddr);
  const si = ipBytes(serverIp);
  const mask = ipBytes(netmask);
  const gw = ipBytes(router);
  const dnsIp = ipBytes(dns);
  const opts = Buffer.from([
    53, 1, msgType,
    54, 4, si[0], si[1], si[2], si[3],
    51, 4, 0, 0, 0x0e, 0x10, /* 3600s lease */
    1, 4, mask[0], mask[1], mask[2], mask[3],
    3, 4, gw[0], gw[1], gw[2], gw[3],
    6, 4, dnsIp[0], dnsIp[1], dnsIp[2], dnsIp[3],
    255,
  ]);
  const bootp = Buffer.alloc(236 + 4 + opts.length);
  bootp[0] = 2; // BOOTREPLY
  bootp[1] = 1; // Ethernet
  bootp[2] = 6; // MAC len
  bootp.writeUInt32BE(req.xid >>> 0, 4);
  bootp[10] = 0x80; // broadcast flag
  yi.copy(bootp, 16);
  si.copy(bootp, 20);
  req.chaddr.copy(bootp, 28, 0, 6);
  bootp.writeUInt32BE(DHCP_MAGIC, 236);
  opts.copy(bootp, 240);
  const udp = udpPayload({ src: si, dst: ALL_IP, srcPort: DHCP_SERVER_PORT, dstPort: DHCP_CLIENT_PORT, data: bootp });
  return ipv4Frame({ dstMac: BROADCAST_MAC, srcMac: AP_MAC, src: si, dst: ALL_IP, proto: PROTO.UDP, payload: udp });
}

export function createEsp8266WifiBridge({ port, notifyGuest }) {
  let apLink = null; /* { config, onFrame, up } from port.wifiLink */
  let staConfig = { ssid: '', password: '', auth: 0 };
  let staAssociated = false;
  let apConfig = { ssid: '', password: '', auth: 0 };
  let apStarted = false;
  let clientConfig = null;
  let clientJoined = false;

  const rxQueue = []; /* { netifIdx, frame: Buffer } */
  const evtQueue = []; /* { kind, data: Uint8Array } */

  const pushEvt = (kind, data) => {
    evtQueue.push({ kind, data });
    notifyGuest();
  };

  const pushRx = (netifIdx, frame) => {
    if (rxQueue.length >= 64) rxQueue.shift();
    rxQueue.push({ netifIdx, frame: Buffer.from(frame) });
    notifyGuest();
  };

  const maybeJoinSoftApClient = () => {
    if (!apStarted || !clientConfig || clientJoined) return;
    if (!apConfig.ssid || clientConfig.ssid !== apConfig.ssid) return;
    if (apConfig.auth !== 0 && clientConfig.password !== apConfig.password) return;
    clientJoined = true;
    const mac = Buffer.from(CLIENT_MAC_BYTES);
    port.radio.fact(encodeRadioSimple(6, [...mac])); // AP_STATION -> SoftApPeer joined
    const data = new Uint8Array(8);
    data.set(mac, 0);
    data[6] = 1; // aid
    pushEvt(HOST_WIFI_EVT.AP_JOINED, data);
  };

  /* 挂接 wifi-ap（站点是 ESP8266 固件自己） */
  port.wifiLink = (config, onFrame) => {
    apLink = { config, onFrame, up: true };
    const send = (frame) => {
      if (!apLink?.up || !staAssociated) return;
      pushRx(0, frame);
    };
    send.power = (on) => {
      if (apLink) apLink.up = Boolean(on);
    };
    return send;
  };

  /* 挂接 wifi-client（虚拟手机加入固件软 AP） */
  port.softAp.onAttach = (config) => {
    clientConfig = config;
    port.after(1000, () => maybeJoinSoftApClient());
  };

  /* 覆盖 softAp.attach 的下行发帧通道，让虚拟手机发出的帧进入 netif 1 RX 队列 */
  const origAttach = port.softAp.attach.bind(port.softAp);
  port.softAp.attach = (client) => {
    origAttach(client);
    return {
      send: (frame) => {
        if (!apStarted || !clientJoined) return;
        pushRx(1, frame);
      },
    };
  };

  return {
    reset() {
      staAssociated = false;
      apStarted = false;
      clientJoined = false;
      rxQueue.length = 0;
      evtQueue.length = 0;
    },

    onStaConfig(ssid, password, auth) {
      staConfig = { ssid, password, auth };
      port.radio.fact(encodeRadioCredential(0, auth, ssid, password, 0));
    },

    onStaConnect() {
      port.radio.fact(encodeRadioSimple(1)); // STA_START
      /* 排在 1 ms 后完成关联：避免在 wifi_station_connect() 同期递归回调用户事件 */
      port.after(1000, () => {
        if (!apLink?.up || apLink.config.ssid !== staConfig.ssid) {
          staAssociated = false;
          const sb = Buffer.from(staConfig.ssid, 'utf8').subarray(0, 32);
          port.radio.fact(Buffer.from([3, REASON.NO_AP_FOUND & 0xff, REASON.NO_AP_FOUND >> 8, sb.length, ...sb]));
          pushEvt(HOST_WIFI_EVT.STA_DISCONN, new Uint8Array([STA_STATUS.NO_AP_FOUND, REASON.NO_AP_FOUND]));
          return;
        }
        const cfg = apLink.config;
        if (cfg.auth === 'wpa3-sae' || (cfg.auth !== 'open' && cfg.password !== staConfig.password)) {
          staAssociated = false;
          const sb = Buffer.from(staConfig.ssid, 'utf8').subarray(0, 32);
          port.radio.fact(Buffer.from([3, REASON.AUTH_FAIL & 0xff, REASON.AUTH_FAIL >> 8, sb.length, ...sb]));
          pushEvt(HOST_WIFI_EVT.STA_DISCONN, new Uint8Array([STA_STATUS.WRONG_PASSWORD, REASON.AUTH_FAIL]));
          return;
        }
        staAssociated = true;
        const sb = Buffer.from(staConfig.ssid, 'utf8').subarray(0, 32);
        const authNum = cfg.auth === 'open' ? 0 : 3;
        port.radio.fact(Buffer.from([2, 1, authNum, sb.length, ...sb])); // STA_CONNECTED
        const data = new Uint8Array(8);
        data.set(AP_MAC, 0);
        data[6] = 1; // channel 1
        pushEvt(HOST_WIFI_EVT.STA_CONN, data);
      });
    },

    onStaDisconnect() {
      if (staAssociated) {
        staAssociated = false;
        const sb = Buffer.from(staConfig.ssid, 'utf8').subarray(0, 32);
        port.radio.fact(Buffer.from([3, REASON.ASSOC_LEAVE & 0xff, REASON.ASSOC_LEAVE >> 8, sb.length, ...sb]));
      }
    },

    onStaGotIp(ip32) {
      port.radio.fact(Buffer.from([4, ip32 & 0xff, (ip32 >>> 8) & 0xff, (ip32 >>> 16) & 0xff, (ip32 >>> 24) & 0xff]));
    },

    onApConfig(ssid, password, auth) {
      apConfig = { ssid, password, auth };
      port.radio.fact(encodeRadioCredential(1, auth, ssid, password, 0));
    },

    onApStart() {
      apStarted = true;
      port.radio.fact(encodeRadioSimple(5)); // AP_START
      port.after(1000, () => maybeJoinSoftApClient());
    },

    onApStop() {
      apStarted = false;
      if (clientJoined) {
        clientJoined = false;
        port.radio.fact(encodeRadioSimple(8, [...CLIENT_MAC_BYTES])); // AP_STATION_LEFT
      }
      port.radio.fact(encodeRadioSimple(7)); // AP_STOP
    },

    /* 固件发出的以太网帧（netif 0 = STA, netif 1 = SoftAP） */
    onTx(netifIdx, frame) {
      if (netifIdx === 1) {
        if (!apStarted) return false;
        const copy = Buffer.from(frame);
        port.after(0, () => port.softAp.fromFirmware(copy));
        return true;
      }
      if (!apLink?.up || !staAssociated) return false;
      /* 拦截 STA 发往 67 端口的 DHCP DISCOVER / REQUEST，由虚拟 AP 回答租约（与 esp-emu 内建 AP 一致） */
      const rx = parseFrame(frame);
      if (rx?.type === ETH.IP && rx.ip?.proto === PROTO.UDP) {
        const udp = parseUdp(rx.ip.payload);
        if (udp?.dstPort === DHCP_SERVER_PORT) {
          const msg = parseDhcp(udp.data);
          if (msg && msg.op === 1 && (msg.type === DHCP.DISCOVER || msg.type === DHCP.REQUEST)) {
            const stationIp = apLink.config.stationIp ?? MODULE_LEASE.ip;
            const gateway = apLink.config.gateway ?? MODULE_LEASE.gateway;
            const replyType = msg.type === DHCP.DISCOVER ? DHCP.OFFER : DHCP.ACK;
            const reply = dhcpReplyFrame({
              req: msg, msgType: replyType, yiaddr: stationIp, serverIp: gateway,
              netmask: MODULE_LEASE.netmask, router: gateway, dns: gateway,
            });
            port.after(500, () => { if (staAssociated && apLink?.up) pushRx(0, reply); });
            return true;
          }
        }
      }
      const copy = Buffer.from(frame);
      port.after(0, () => { if (apLink?.up) apLink.onFrame(copy); });
      return true;
    },

    peekRx() {
      if (!rxQueue.length) return 0;
      const top = rxQueue[0];
      return ((top.netifIdx & 0xffff) << 16) | (top.frame.length & 0xffff);
    },

    popRx() {
      return rxQueue.shift() ?? null;
    },

    popEvt() {
      return evtQueue.shift() ?? null;
    },

    get clientMac() { return CLIENT_MAC_TEXT; },
  };
}
