/**
 * [INPUT]: 无依赖；报文格式依据 RFC 2131（BOOTP/DHCP 消息、客户端状态机）与 RFC 2132（选项）。
 * [OUTPUT]: 对外提供 DHCP（消息类型）、dhcpClientMessage({type, xid, mac, requested?, server?, hostname?}) → UDP 载荷、parseDhcp(data) → {op, xid, chaddr, yiaddr, type, options} | null、leaseOf(message)。
 * [POS]: sim/devices/net 的 DHCP 客户端编解码（wifi-client 用：虚拟手机从固件软 AP 上的 DHCP 服务器租地址）；只做字节，不持有状态，不做服务器。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ipText } from './packets.mjs';

/* RFC 2132 §9.6 消息类型 */
export const DHCP = Object.freeze({ DISCOVER: 1, OFFER: 2, REQUEST: 3, DECLINE: 4, ACK: 5, NAK: 6, RELEASE: 7, INFORM: 8 });
export const DHCP_TYPE_NAME = Object.freeze({ 1: 'discover', 2: 'offer', 3: 'request', 4: 'decline', 5: 'ack', 6: 'nak', 7: 'release', 8: 'inform' });
export const DHCP_SERVER_PORT = 67;
export const DHCP_CLIENT_PORT = 68;
const MAGIC = 0x63825363;
const FIXED = 236; // op..file（RFC 2131 §2 图 1），之后是 4 字节魔数与选项
/* 选项编号（RFC 2132）：子网掩码 1、路由器 3、DNS 6、主机名 12、请求的地址 50、租期 51、消息类型 53、服务器标识 54、参数请求表 55、客户端标识 61 */
const OPT = { MASK: 1, ROUTER: 3, DNS: 6, HOSTNAME: 12, REQUESTED: 50, LEASE: 51, TYPE: 53, SERVER: 54, PARAMS: 55, CLIENT_ID: 61, END: 255, PAD: 0 };

/**
 * 客户端发出的消息（DISCOVER / REQUEST / RELEASE）。flags 置广播位（RFC 2131 §4.1：还没有地址的客户端要求服务器广播应答），
 * 客户端标识 = 硬件类型 1 + MAC（§4.2），REQUEST 在选择状态带 requested（option 50）与 server（option 54）。
 */
export function dhcpClientMessage({ type, xid, mac, requested = null, server = null, hostname = null, ciaddr = null }) {
  const head = Buffer.alloc(FIXED + 4);
  head[0] = 1; head[1] = 1; head[2] = 6; // BOOTREQUEST、以太网、硬件地址长度 6
  head.writeUInt32BE(xid >>> 0, 4);
  if (type !== DHCP.RELEASE) head.writeUInt16BE(0x8000, 10);
  if (ciaddr) Buffer.from(ciaddr.split('.').map(Number)).copy(head, 12);
  mac.copy(head, 28);
  head.writeUInt32BE(MAGIC, FIXED);
  const opts = [OPT.TYPE, 1, type, OPT.CLIENT_ID, 7, 1, ...mac];
  if (requested) opts.push(OPT.REQUESTED, 4, ...requested.split('.').map(Number));
  if (server) opts.push(OPT.SERVER, 4, ...server.split('.').map(Number));
  if (hostname && type !== DHCP.RELEASE) { const name = Buffer.from(hostname, 'latin1'); opts.push(OPT.HOSTNAME, name.length, ...name); }
  if (type === DHCP.DISCOVER || type === DHCP.REQUEST) opts.push(OPT.PARAMS, 4, OPT.MASK, OPT.ROUTER, OPT.DNS, OPT.LEASE);
  opts.push(OPT.END);
  return Buffer.concat([head, Buffer.from(opts)]);
}

/** 服务器（或任何人）发来的 DHCP 消息；不是合法 DHCP（长度不够、魔数不对、没有消息类型）返回 null。 */
export function parseDhcp(data) {
  if (data.length < FIXED + 4 || data.readUInt32BE(FIXED) !== MAGIC) return null;
  const options = new Map();
  for (let at = FIXED + 4; at < data.length;) {
    const code = data[at];
    if (code === OPT.END) break;
    if (code === OPT.PAD) { at++; continue; }
    const len = data[at + 1];
    if (len === undefined || at + 2 + len > data.length) return null;
    options.set(code, data.subarray(at + 2, at + 2 + len));
    at += 2 + len;
  }
  const type = options.get(OPT.TYPE)?.[0];
  if (!type) return null;
  return { op: data[0], xid: data.readUInt32BE(4), chaddr: data.subarray(28, 34), yiaddr: ipText(data.subarray(16, 20)), type, options };
}

const ipOpt = (m, code) => { const v = m.options.get(code); return v && v.length >= 4 ? ipText(v.subarray(0, 4)) : null; };

/** OFFER / ACK 里的租约：地址、掩码、网关（第一个路由器）、DNS、服务器标识、租期（秒，没给为 null） */
export function leaseOf(m) {
  const lease = m.options.get(OPT.LEASE);
  return {
    ip: m.yiaddr, netmask: ipOpt(m, OPT.MASK), gateway: ipOpt(m, OPT.ROUTER), dns: ipOpt(m, OPT.DNS), server: ipOpt(m, OPT.SERVER),
    leaseSeconds: lease && lease.length === 4 ? lease.readUInt32BE(0) : null,
  };
}
