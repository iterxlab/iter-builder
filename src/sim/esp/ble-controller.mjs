/**
 * [INPUT]: 无依赖；命令与事件格式依据 Bluetooth Core Specification Vol 4 Part E（HCI），特性位依据 Vol 2 Part C §3.3（LMP 特性）与 Vol 6 Part B §4.6（LE 特性）。
 * [OUTPUT]: 对外提供 BleController（port.ble）：fromHost(packet)、nextEvent()、attachPeer(peer) → link、restart()（芯片冷启动）、refusedCommands()；BR_EDR_NAMES（常见 BR/EDR 命令名）。
 *           link：connect(address, addressType?) 对端作为中心连上固件的广播；advertise(adv) 对端发一次广播事件（固件在扫描或发起连接时收到）；sendAcl(l2cap)；disconnect() 对端断开；drop() 对端消失（掉电）；handle / connected。
 *           peer 回调：onCommand(opcode, params)、onAcl(l2cap)、onConnected(info)（固件的中心连上了它）、onLinkDown(reason)（固件断开、控制器复位）。
 * [POS]: sim/esp 的 HCI 层；固件协议栈保持真实，这里只回答它对控制器的询问并承载 ACL。
 *        这是一个只有 LE 的控制器（经典 ESP32 的硅片是双模，这里没有 BR/EDR 基带）：LMP 特性第 0 页置 “BR/EDR Not Supported”（位 37）与 “LE Supported (Controller)”（位 38），其余 BR/EDR 特性位为 0；
 *        BR/EDR 命令（查询、寻呼、扫描使能、本机名字、设备类别、SSP……）回 Unknown HCI Command（Vol 4 Part E §4.5；Link Control 组的这类命令按规范是 Command Status 形态），不装作成功；
 *        被拒的命令按 opcode 计数（refusedCommands），经典蓝牙固件的结果警告据此说明“控制器拒绝了哪些 BR/EDR 命令”。
 *        Read Local Supported Commands 由同一张命令表算出（Vol 4 Part E §6.27 的位置），应答与声明不会漂移。Write LE Host Support 记下主机的 LE 位，扩展特性第 1 页如实回给主机（双模主机 Bluedroid 据此启用 LE）。
 *        多个对端（虚拟手机 ble-central、虚拟外设 ble-peripheral）可同时挂在一个控制器上：每个对端最多一条连接，连接句柄从 0x0040 起分配，ACL 按句柄路由；
 *        扫描与发起连接按固件给的扫描参数（间隔、窗口、主动/被动、过滤策略与过滤接受列表、重复过滤）判断哪次广播被收到；事件按固件的 Event Mask / LE Event Mask 过滤。
 *        HCI Reset 与芯片冷启动清掉连接、扫描、发起连接、过滤列表与事件掩码，连接上的对端收到 onLinkDown（复位后不发断开事件，Vol 4 Part E §7.3.2）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const H4 = { COMMAND: 1, ACL: 2, EVENT: 4 };
const EVENT = { DISCONNECT_COMPLETE: 0x05, REMOTE_VERSION: 0x0c, COMMAND_COMPLETE: 0x0e, COMMAND_STATUS: 0x0f, NUM_COMPLETED: 0x13, LE_META: 0x3e };
const LE_EVENT = { CONNECTION_COMPLETE: 0x01, ADVERTISING_REPORT: 0x02, CONNECTION_UPDATE: 0x03, REMOTE_FEATURES: 0x04 };
/* Vol 1 Part F 错误码 */
const STATUS = { OK: 0x00, UNKNOWN_COMMAND: 0x01, UNKNOWN_CONNECTION: 0x02, CONNECTION_TIMEOUT: 0x08, DISALLOWED: 0x0c, INVALID_PARAMETERS: 0x12, REMOTE_USER_TERMINATED: 0x13, LOCAL_HOST_TERMINATED: 0x16 };
const FIRST_HANDLE = 0x0040;
const LE_FEATURES = [0x01, 0, 0, 0, 0, 0, 0, 0];   // 只有 LE Encryption
const BD_ADDR = [0x62, 0x72, 0x65, 0x74, 0x69, 0x02];
/* LMP 特性第 0 页：只有位 37（BR/EDR Not Supported）与位 38（LE Supported (Controller)） */
const LMP_FEATURES = [0, 0, 0, 0, 0x60, 0, 0, 0];
const LE_HOST_BIT = 0x02; const SIMULTANEOUS_HOST_BIT = 0x04;   // 扩展特性第 1 页（主机特性）位 1、位 2
const VERSION = [0x09, 0x00, 0x00, 0x09, 0xff, 0xff, 0x00, 0x00];   // HCI 5.0、LMP/LL 5.0、厂商 0xFFFF（规范保留的测试值）
const u16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const SLOT_US = 625;
/* 事件掩码缺省（Vol 4 Part E §7.3.1：0x00001FFFFFFFFFFF；LE Meta 的位 61 缺省不开）与 LE 事件掩码缺省（§7.8.1：0x1F） */
const DEFAULT_EVENT_MASK = 0x00001fffffffffffn; const DEFAULT_LE_MASK = 0x1fn;
const EVENT_MASK_BIT = { [EVENT.DISCONNECT_COMPLETE]: 4n, [EVENT.REMOTE_VERSION]: 11n, [EVENT.LE_META]: 61n };
const ADV_TYPE = { ADV_IND: 0x00, ADV_DIRECT_IND: 0x01, ADV_SCAN_IND: 0x02, ADV_NONCONN_IND: 0x03, SCAN_RSP: 0x04 };

/*
 * 命令表：opcode → {bit: [Supported Commands 的字节, 位]（Vol 4 Part E §6.27）, returns: 返回参数（数组，或 (控制器, 参数) → 数组 | {status?, params, after?: Command Complete 之后的事件}）}。
 * 只收 LE 控制器的命令；不在表里的（BR/EDR 命令、厂商命令）一律 Unknown HCI Command。
 */
const C = (octet, bit, returns = []) => ({ bit: [octet, bit], returns });
const COMMANDS = {
  0x0c01: C(5, 6, (c, p) => { c.eventMask = p.readBigUInt64LE(0); return []; }),          // Set Event Mask
  0x0c03: C(5, 7, (c) => { c.resetState(); return []; }),                                 // Reset
  0x0c31: C(10, 5),                                                                         // Set Controller To Host Flow Control
  0x0c33: C(10, 6),                                                                         // Host Buffer Size
  0x0c35: C(10, 7),                                                                         // Host Number Of Completed Packets
  0x0c63: C(22, 2),                                                                         // Set Event Mask Page 2
  0x0c6c: C(24, 5, (c) => [c.hostFeatures & LE_HOST_BIT ? 1 : 0, c.hostFeatures & SIMULTANEOUS_HOST_BIT ? 1 : 0]),   // Read LE Host Support
  0x0c6d: C(24, 6, (c, p) => { c.hostFeatures = (p[0] ? LE_HOST_BIT : 0) | (p[1] ? SIMULTANEOUS_HOST_BIT : 0); return []; }),   // Write LE Host Support
  0x1001: C(14, 3, VERSION),                                                                // Read Local Version Information
  0x1002: C(14, 4, () => SUPPORTED_COMMANDS),                                               // Read Local Supported Commands
  0x1003: C(14, 5, LMP_FEATURES),                                                           // Read Local Supported Features
  /* Read Local Extended Features：第 0 页 = LMP 特性，第 1 页 = 主机写进来的主机特性；最大页号 1，其余页号参数不合法 */
  0x1004: C(14, 6, (c, [page]) => (page === 0 ? [0, 1, ...LMP_FEATURES] : page === 1 ? [1, 1, c.hostFeatures, 0, 0, 0, 0, 0, 0, 0] : { status: STATUS.INVALID_PARAMETERS, params: [page, 1, 0, 0, 0, 0, 0, 0, 0, 0] })),
  0x1005: C(14, 7, [...u16(251), 0, ...u16(10), 0, 0]),                                     // Read Buffer Size（ACL 251 × 10，没有同步链路缓冲）
  0x1009: C(15, 1, BD_ADDR),                                                                // Read BD_ADDR
  0x2001: C(25, 0, (c, p) => { c.leEventMask = p.readBigUInt64LE(0); return []; }),        // LE Set Event Mask
  0x2002: C(25, 1, [...u16(251), 10]),                                                      // LE Read Buffer Size
  0x2003: C(25, 2, LE_FEATURES),                                                            // LE Read Local Supported Features
  0x2005: C(25, 4),                                                                         // LE Set Random Address
  0x2006: C(25, 5),                                                                         // LE Set Advertising Parameters
  0x2007: C(25, 6, [0x09]),                                                                 // LE Read Advertising Physical Channel Tx Power
  0x2008: C(25, 7),                                                                         // LE Set Advertising Data
  0x2009: C(26, 0),                                                                         // LE Set Scan Response Data
  0x200a: C(26, 1),                                                                         // LE Set Advertising Enable
  0x200b: C(26, 2, (c, p) => c.setScanParameters(p)),                                       // LE Set Scan Parameters
  0x200c: C(26, 3, (c, p) => c.setScanEnable(p)),                                           // LE Set Scan Enable
  0x200e: C(26, 5, (c) => c.cancelCreate()),                                                // LE Create Connection Cancel
  0x200f: C(26, 6, [16]),                                                                   // LE Read Filter Accept List Size
  0x2010: C(26, 7, (c) => { c.acceptList.clear(); return []; }),                           // LE Clear Filter Accept List
  0x2011: C(27, 0, (c, p) => { c.acceptList.add(addressKey(p[0], p.subarray(1, 7))); return []; }),      // LE Add Device To Filter Accept List
  0x2012: C(27, 1, (c, p) => { c.acceptList.delete(addressKey(p[0], p.subarray(1, 7))); return []; }),   // LE Remove Device From Filter Accept List
  0x2018: C(27, 7, [1, 2, 3, 4, 5, 6, 7, 8]),                                               // LE Rand
  0x201c: C(28, 3, new Array(8).fill(0xff)),                                                // LE Read Supported States
  0x2023: C(33, 7, [...u16(251), ...u16(2120)]),                                            // LE Read Suggested Default Data Length
  0x2024: C(34, 0),                                                                         // LE Write Suggested Default Data Length
  0x2027: C(34, 3),                                                                         // LE Add Device To Resolving List
  0x2028: C(34, 4),                                                                         // LE Remove Device From Resolving List
  0x2029: C(34, 5),                                                                         // LE Clear Resolving List
  0x202a: C(34, 6, [8]),                                                                    // LE Read Resolving List Size
  0x202d: C(35, 1),                                                                         // LE Set Address Resolution Enable
  0x202e: C(35, 2),                                                                         // LE Set Resolvable Private Address Timeout
  0x202f: C(35, 3, [...u16(251), ...u16(2120), ...u16(251), ...u16(2120)]),                // LE Read Maximum Data Length
  0x2031: C(35, 5),                                                                         // LE Set Default PHY
};

/* 异步命令：先回 Command Status，结果作为独立事件后到（NimBLE 要等对端特性结果才上报连接建立）；返回 null 表示 Command Status 带了错误、没有结果事件 */
const ASYNC = {
  0x0406: { bit: [0, 5], run: (c, p) => c.hostDisconnect(p.readUInt16LE(0) & 0x0fff) },                 // Disconnect
  0x041d: { bit: [2, 7], run: (c, p) => c.onLink(p, (h) => [EVENT.REMOTE_VERSION, [STATUS.OK, ...u16(h), ...VERSION.slice(3)]]) },   // Read Remote Version Information
  0x200d: { bit: [26, 4], run: (c, p) => c.createConnection(p) },                                       // LE Create Connection
  /* LE Connection Update：参数 handle、间隔 min/max、延迟、监督超时；结果用 max 作新间隔 */
  0x2013: { bit: [27, 2], run: (c, p) => c.onLink(p, (h) => [EVENT.LE_META, [LE_EVENT.CONNECTION_UPDATE, STATUS.OK, ...u16(h), ...p.subarray(4, 6), ...p.subarray(6, 8), ...p.subarray(8, 10)]]) },
  0x2016: { bit: [27, 5], run: (c, p) => c.onLink(p, (h) => [EVENT.LE_META, [LE_EVENT.REMOTE_FEATURES, STATUS.OK, ...u16(h), ...LE_FEATURES]]) },   // LE Read Remote Features
};

const SUPPORTED_COMMANDS = (() => {
  const out = new Array(64).fill(0);
  for (const { bit: [octet, bit] } of [...Object.values(COMMANDS), ...Object.values(ASYNC)]) out[octet] |= 1 << bit;
  return out;
})();

/* Link Control（OGF 1）与 Link Policy（OGF 2）里按规范以 Command Status 应答的命令：不支持时同样以 Command Status 报 Unknown HCI Command，主机按它等待的事件收到失败 */
const LC_COMPLETE = new Set([0x0402, 0x0403, 0x0404, 0x0408, 0x040b, 0x040c, 0x040d, 0x040e, 0x041a, 0x042b, 0x042c, 0x042d, 0x042e, 0x042f, 0x0430, 0x0433, 0x0434]);
const LP_STATUS = new Set([0x0801, 0x0803, 0x0804, 0x0807, 0x080b, 0x0810]);
const statusShaped = (opcode) => ((opcode >> 10) === 0x01 ? !LC_COMPLETE.has(opcode) : LP_STATUS.has(opcode));

/** 经典蓝牙主机常发的 BR/EDR 命令名（Vol 4 Part E §7），只用于把被拒的命令写得可读 */
export const BR_EDR_NAMES = {
  0x0401: 'Inquiry', 0x0405: 'Create_Connection', 0x0409: 'Accept_Connection_Request', 0x0419: 'Remote_Name_Request', 0x080f: 'Write_Default_Link_Policy_Settings',
  0x0c05: 'Set_Event_Filter', 0x0c13: 'Write_Local_Name', 0x0c14: 'Read_Local_Name', 0x0c18: 'Write_Page_Timeout', 0x0c1a: 'Write_Scan_Enable', 0x0c1c: 'Write_Page_Scan_Activity',
  0x0c1e: 'Write_Inquiry_Scan_Activity', 0x0c24: 'Write_Class_Of_Device', 0x0c2f: 'Write_Synchronous_Flow_Control_Enable', 0x0c3a: 'Write_Current_IAC_LAP',
  0x0c43: 'Write_Inquiry_Scan_Type', 0x0c45: 'Write_Inquiry_Mode', 0x0c47: 'Write_Page_Scan_Type', 0x0c52: 'Write_Extended_Inquiry_Response', 0x0c56: 'Write_Simple_Pairing_Mode',
  0x0c5b: 'Write_Default_Erroneous_Data_Reporting', 0x0c7a: 'Write_Secure_Connections_Host_Support',
};

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const addressKey = (type, bytes) => {
  if (bytes.length === 6) {
    return `${type & 1}:${HEX_BYTE[bytes[0]]}${HEX_BYTE[bytes[1]]}${HEX_BYTE[bytes[2]]}${HEX_BYTE[bytes[3]]}${HEX_BYTE[bytes[4]]}${HEX_BYTE[bytes[5]]}`;
  }
  let hex = `${type & 1}:`;
  for (let i = 0; i < bytes.length; i++) hex += HEX_BYTE[bytes[i]];
  return hex;
};
const inWindow = (now, start, interval, window) => window >= interval || ((now - start) % interval) < window;
const LE_META_MASK = 1n << 61n;
const LE_SUB_MASK = [0n, 1n, 2n, 4n, 8n];

const EMPTY_EVENT = Buffer.alloc(0);
const event = (code, params) => {
  const n = params.length;
  const out = Buffer.allocUnsafe(3 + n);
  out[0] = H4.EVENT; out[1] = code; out[2] = n;
  if (Buffer.isBuffer(params)) params.copy(out, 3);
  else for (let i = 0; i < n; i++) out[3 + i] = params[i];
  return out;
};
const commandComplete = (opcode, status, params) => {
  const n = params.length;
  const out = Buffer.allocUnsafe(7 + n);
  out[0] = H4.EVENT; out[1] = EVENT.COMMAND_COMPLETE; out[2] = 4 + n;
  out[3] = 1; out[4] = opcode & 0xff; out[5] = (opcode >> 8) & 0xff; out[6] = status;
  for (let i = 0; i < n; i++) out[7 + i] = params[i];
  return out;
};
const commandStatus = (opcode, status) => {
  const out = Buffer.allocUnsafe(7);
  out[0] = H4.EVENT; out[1] = EVENT.COMMAND_STATUS; out[2] = 4;
  out[3] = status; out[4] = 1; out[5] = opcode & 0xff; out[6] = (opcode >> 8) & 0xff;
  return out;
};

export class BleController {
  constructor({ nowUs = () => 0 } = {}) {
    this.nowUs = nowUs;
    this.queue = []; this.queueHead = 0; this.peers = []; this.links = new Map(); this.peerHandles = new Map(); this.refused = new Map();
    this.resetState();
  }

  /* HCI Reset（§7.3.2）：控制器回到上电状态；连接直接没了，不发断开事件 */
  resetState() {
    for (const [, link] of this.links) link.peer.onLinkDown?.('reset');
    this.links.clear();
    this.peerHandles.clear();
    this.queue.length = 0;
    this.queueHead = 0;
    this.eventMask = DEFAULT_EVENT_MASK; this.leEventMask = DEFAULT_LE_MASK; this.hostFeatures = 0;
    this.scan = { type: 0, intervalUs: 0x10 * SLOT_US, windowUs: 0x10 * SLOT_US, filter: 0, enabled: false, filterDuplicates: false, startUs: 0, seen: new Set() };
    this.initiating = null; this.acceptList = new Set();
  }

  /** 芯片冷启动（端口上电）：控制器复位，被拒命令的计数也从这次启动重新算 */
  restart() { this.resetState(); this.refused.clear(); }

  /** 本次启动里控制器拒绝的命令（不在 LE 控制器命令表里）：[{opcode: '0x0c1a', name, count}]，name 只有常见 BR/EDR 命令才有 */
  refusedCommands() {
    return [...this.refused].map(([opcode, count]) => ({ opcode: `0x${opcode.toString(16).padStart(4, '0')}`, ...(BR_EDR_NAMES[opcode] ? { name: BR_EDR_NAMES[opcode] } : {}), count }));
  }

  attachPeer(peer) {
    this.peers.push(peer);
    const c = this;
    return {
      get handle() { return c.peerHandles.get(peer) ?? null; },
      get connected() { return c.peerHandles.has(peer); },
      /* 对端作为中心连上固件的广播（固件是外设，角色 0x01） */
      connect(address, addressType = 0) {
        const existing = c.peerHandles.get(peer);
        if (existing !== undefined) return existing;
        const handle = c.open(peer, 0x01, addressType, address, { intervalSlots: 24, latency: 0, timeout: 400 });
        return handle;
      },
      /* 对端发一次广播事件；返回固件这次收没收到（被扫描收到 / 发起连接连上） */
      advertise(adv) { return c.advertisement(peer, adv); },
      sendAcl(l2cap) {
        const handle = c.peerHandles.get(peer);
        if (handle === undefined) return false;
        const n = l2cap.length;
        const out = Buffer.allocUnsafe(5 + n);
        out[0] = H4.ACL;
        out[1] = handle & 0xff;
        out[2] = ((handle >> 8) & 0x0f) | 0x20;
        out[3] = n & 0xff;
        out[4] = (n >> 8) & 0xff;
        l2cap.copy(out, 5);
        c.queue.push(out);
        return true;
      },
      /* 对端断开（Remote User Terminated）；drop：对端消失（掉电），固件的链路监督超时，原因 Connection Timeout（不等监督超时的时长） */
      disconnect() { c.peerGone(peer, STATUS.REMOTE_USER_TERMINATED); },
      drop() { c.peerGone(peer, STATUS.CONNECTION_TIMEOUT); },
    };
  }

  /* 固件轮询取事件；空包表示暂时没有 */
  nextEvent() {
    if (this.queueHead >= this.queue.length) return EMPTY_EVENT;
    const ev = this.queue[this.queueHead];
    this.queue[this.queueHead++] = undefined;
    if (this.queueHead === this.queue.length) { this.queue.length = 0; this.queueHead = 0; }
    return ev;
  }

  /* 事件掩码：被固件屏蔽的事件不发（Vol 4 Part E §7.3.1、§7.8.1） */
  emit(code, params) {
    const bit = EVENT_MASK_BIT[code];
    if (bit !== undefined && !((this.eventMask >> bit) & 1n)) return;
    if (code === EVENT.LE_META) {
      const sub = params[0];
      const subMask = sub < LE_SUB_MASK.length ? LE_SUB_MASK[sub] : (1n << BigInt(sub - 1));
      if (!(this.leEventMask & subMask)) return;
    }
    this.queue.push(event(code, params));
  }

  fromHost(packet) {
    const t = packet[0];
    if (t === H4.COMMAND) this.command(packet.readUInt16LE(1), packet.subarray(4));
    else if (t === H4.ACL) this.acl(packet);
  }

  command(opcode, params) {
    for (let i = 0; i < this.peers.length; i++) this.peers[i].onCommand?.(opcode, params);
    const async = ASYNC[opcode];
    if (async) {
      const out = async.run(this, params);
      this.queue.push(commandStatus(opcode, out?.status ?? STATUS.OK));
      if (out?.event) this.emit(...out.event);
      return;
    }
    const known = COMMANDS[opcode];
    if (!known) {
      this.refused.set(opcode, (this.refused.get(opcode) ?? 0) + 1);
      this.queue.push(statusShaped(opcode) ? commandStatus(opcode, STATUS.UNKNOWN_COMMAND) : commandComplete(opcode, STATUS.UNKNOWN_COMMAND, EMPTY_EVENT));
      return;
    }
    const r = typeof known.returns === 'function' ? known.returns(this, params) : known.returns;
    if (Array.isArray(r)) {
      this.queue.push(commandComplete(opcode, STATUS.OK, r));
      return;
    }
    this.queue.push(commandComplete(opcode, r.status ?? STATUS.OK, r.params));
    const after = r.after;
    if (after) for (let i = 0; i < after.length; i++) this.emit(...after[i]);
  }

  /* 针对已有连接的异步命令：句柄不存在时 Command Status 报 Unknown Connection Identifier */
  onLink(p, result) {
    const handle = p.readUInt16LE(0) & 0x0fff;
    return this.links.has(handle) ? { event: result(handle) } : { status: STATUS.UNKNOWN_CONNECTION };
  }

  acl(packet) {
    const handle = packet.readUInt16LE(1) & 0x0fff; const length = packet.readUInt16LE(3); const payload = packet.subarray(5, 5 + length);
    const ev = Buffer.allocUnsafe(8);
    ev[0] = H4.EVENT; ev[1] = EVENT.NUM_COMPLETED; ev[2] = 5;
    ev[3] = 1; ev[4] = handle & 0xff; ev[5] = (handle >> 8) & 0xff; ev[6] = 1; ev[7] = 0;
    this.queue.push(ev);
    this.links.get(handle)?.peer.onAcl?.(payload);
  }

  open(peer, role, addressType, address, { intervalSlots, latency, timeout }) {
    let handle = FIRST_HANDLE;
    while (this.links.has(handle)) handle++;
    this.links.set(handle, { peer, role });
    this.peerHandles.set(peer, handle);
    if ((this.eventMask & LE_META_MASK) && (this.leEventMask & LE_SUB_MASK[LE_EVENT.CONNECTION_COMPLETE])) {
      const out = Buffer.allocUnsafe(22);
      out[0] = H4.EVENT; out[1] = EVENT.LE_META; out[2] = 19;
      out[3] = LE_EVENT.CONNECTION_COMPLETE; out[4] = STATUS.OK;
      out[5] = handle & 0xff; out[6] = (handle >> 8) & 0xff;
      out[7] = role; out[8] = addressType;
      for (let i = 0; i < 6; i++) out[9 + i] = address[i];
      out[15] = intervalSlots & 0xff; out[16] = (intervalSlots >> 8) & 0xff;
      out[17] = latency & 0xff; out[18] = (latency >> 8) & 0xff;
      out[19] = timeout & 0xff; out[20] = (timeout >> 8) & 0xff;
      out[21] = 0x00;
      this.queue.push(out);
    }
    return handle;
  }

  hostDisconnect(handle) {
    const link = this.links.get(handle);
    if (!link) return { status: STATUS.UNKNOWN_CONNECTION };
    this.links.delete(handle);
    this.peerHandles.delete(link.peer);
    link.peer.onLinkDown?.('firmware');
    return { event: [EVENT.DISCONNECT_COMPLETE, [STATUS.OK, ...u16(handle), STATUS.LOCAL_HOST_TERMINATED]] };
  }

  peerGone(peer, reason) {
    const handle = this.peerHandles.get(peer);
    if (handle === undefined) return;
    this.peerHandles.delete(peer);
    this.links.delete(handle);
    this.emit(EVENT.DISCONNECT_COMPLETE, [STATUS.OK, ...u16(handle), reason]);
  }

  /* LE Set Scan Parameters（§7.8.10）：扫描进行中不许改 */
  setScanParameters(p) {
    if (this.scan.enabled) return { status: STATUS.DISALLOWED, params: [] };
    Object.assign(this.scan, { type: p[0], intervalUs: p.readUInt16LE(1) * SLOT_US, windowUs: p.readUInt16LE(3) * SLOT_US, filter: p[6] });
    return [];
  }

  /* LE Set Scan Enable（§7.8.11）：开扫描时重复过滤从头算 */
  setScanEnable(p) {
    const enable = p[0] === 1;
    if (enable && !this.scan.enabled) { this.scan.startUs = this.nowUs(); this.scan.seen.clear(); }
    this.scan.enabled = enable; this.scan.filterDuplicates = p[1] === 1;
    return [];
  }

  /* LE Create Connection（§7.8.12）：记下发起参数，目标的下一次可连接广播落在发起窗口里时连上 */
  createConnection(p) {
    if (this.initiating) return { status: STATUS.DISALLOWED };
    this.initiating = {
      intervalUs: p.readUInt16LE(0) * SLOT_US, windowUs: p.readUInt16LE(2) * SLOT_US, filter: p[4], peer: addressKey(p[5], p.subarray(6, 12)),
      intervalSlots: p.readUInt16LE(15), latency: p.readUInt16LE(17), timeout: p.readUInt16LE(19), startUs: this.nowUs(),
    };
    return {};
  }

  /* LE Create Connection Cancel（§7.8.13）：没有在发起时 Command Disallowed；取消后 LE Connection Complete 报 Unknown Connection Identifier */
  cancelCreate() {
    if (!this.initiating) return { status: STATUS.DISALLOWED, params: [] };
    this.initiating = null;
    return { params: [], after: [[EVENT.LE_META, [LE_EVENT.CONNECTION_COMPLETE, STATUS.UNKNOWN_CONNECTION, ...new Array(17).fill(0)]]] };
  }

  /*
   * 对端的一次广播事件 adv = {address（线上字节序）, addressType, type: ADV_IND | ADV_SCAN_IND | ADV_NONCONN_IND, data, scanResponse, rssi}。
   * 发起连接优先：目标地址（或过滤接受列表）匹配、广播可连接、落在发起窗口里 → 建立连接（固件是中心，角色 0x00）。
   * 否则扫描开着、落在扫描窗口里、过滤策略接受 → 广播报告；主动扫描遇到可扫描的广播再报一条扫描响应。重复过滤开着时同一地址的同类报告只报一次。
   */
  advertisement(peer, adv) {
    const ini = this.initiating;
    const s = this.scan;
    if (!ini && !s.enabled) return { connected: false, reported: false, scanned: false };
    const now = this.nowUs(); const key = addressKey(adv.addressType, adv.address);
    const connectable = adv.type === 'ADV_IND';
    const linked = this.peerHandles.has(peer);
    if (ini && connectable && !linked && (ini.filter ? this.acceptList.has(key) : ini.peer === key) && inWindow(now, ini.startUs, ini.intervalUs, ini.windowUs)) {
      this.initiating = null;
      const handle = this.open(peer, 0x00, adv.addressType, [...adv.address], ini);
      peer.onConnected?.({ handle, intervalSlots: ini.intervalSlots, latency: ini.latency, timeout: ini.timeout });
      return { connected: true, reported: false, scanned: false };
    }
    if (!s.enabled || !inWindow(now, s.startUs, s.intervalUs, s.windowUs)) return { connected: false, reported: false, scanned: false };
    if ((s.filter & 1) && !this.acceptList.has(key)) return { connected: false, reported: false, scanned: false };
    const emitReport = (type, data, seenKey) => {
      if (s.filterDuplicates && s.seen.has(seenKey)) return false;
      s.seen.add(seenKey);
      if ((this.eventMask & LE_META_MASK) && (this.leEventMask & LE_SUB_MASK[LE_EVENT.ADVERTISING_REPORT])) {
        const dlen = data.length;
        const out = Buffer.allocUnsafe(15 + dlen);
        out[0] = H4.EVENT; out[1] = EVENT.LE_META; out[2] = 12 + dlen;
        out[3] = LE_EVENT.ADVERTISING_REPORT; out[4] = 1; out[5] = type; out[6] = adv.addressType;
        const addr = adv.address;
        out[7] = addr[0]; out[8] = addr[1]; out[9] = addr[2]; out[10] = addr[3]; out[11] = addr[4]; out[12] = addr[5];
        out[13] = dlen;
        if (dlen) {
          if (Buffer.isBuffer(data)) data.copy(out, 14);
          else out.set(data, 14);
        }
        out[14 + dlen] = adv.rssi & 0xff;
        this.queue.push(out);
      }
      return true;
    };
    const reported = emitReport(ADV_TYPE[adv.type], adv.data, `adv:${key}`);
    const scannable = adv.type === 'ADV_IND' || adv.type === 'ADV_SCAN_IND';
    const scanned = s.type === 1 && scannable;
    if (scanned) emitReport(ADV_TYPE.SCAN_RSP, adv.scanResponse, `rsp:${key}`);
    return { connected: false, reported, scanned };
  }
}
