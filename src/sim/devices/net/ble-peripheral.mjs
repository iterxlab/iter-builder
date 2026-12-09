/**
 * [INPUT]: 依赖 ../define 的参数规格与 observe，./gatt 的 ATT 编码、UUID 规范化与广播数据编码，引擎的虚拟 LE 控制器（attachPeer 得到的 link）；
 *          格式依据 Bluetooth Core Specification Vol 6 Part B §4.4.2（广播事件与 advDelay）、Vol 4 Part E §7.7.65.2（LE Advertising Report）、Vol 3 Part F（ATT 服务器）、Part G（GATT 属性表布局）、Part H §3.5.5（SMP Pairing Failed）。
 * [OUTPUT]: 对外提供 blePeripheral 设备定义（type 'ble-peripheral'）：参数声明广播内容与 GATT 表；set 改广播；动作 value（静默改值）、notify（改值并通知 / 指示已订阅的中心）、disconnect。
 * [POS]: sim/devices/net 的“虚拟外设 / 信标”：固件做 BLE 中心或扫描者时的对端。广播按广播间隔（加确定性的 advDelay）发生，固件扫描时由控制器按扫描参数决定收不收得到；
 *        主动扫描且广播可扫描时固件另收到扫描响应。固件的中心连上之后，这里是真实的 ATT 服务器：属性表由参数生成（服务声明、特征声明、特征值、有通知 / 指示时自动带 CCCD、声明的描述符），
 *        读写权限按特征属性执行，准备写队列在执行时原子生效，错误码按 Vol 3 Part F 表 3.4；读、写、订阅都记进 state。
 *        不建模的：配对 / 加密（SMP Pairing Request 回 Pairing Not Supported，计 unmodeled——真外设可能接受配对）、Read Multiple、签名写，及 ATT 里没有列出的其他请求（Request Not Supported + unmodeled）。
 *        广播内容可以用字段（name、advertisedServices、manufacturerData、serviceData、txPower、flags）组合，也可以用 advertisingData / scanResponseData 原样给出（iBeacon、Eddystone 等任意布局），超过 31 字节在运行前失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { any, flag, int, noArgs, oneOf, observe } from '../define.mjs';
import { ATT, ATT_CID, ATT_DEFAULT_MTU as DEFAULT_MTU, ATT_ERROR, ATT_LOCAL_MTU as SERVER_MTU, ATT_MAX_VALUE as MAX_VALUE, GATT_UUID, MAC, attrValueBytes as bytesOf, attrValueProblem, canonicalUuid, encodeAd, macBytes, uuidBytes } from './gatt.mjs';

const SMP_CID = 0x0006; const SMP_PAIRING_REQUEST = 0x01; const SMP_PAIRING_FAILED = 0x05; const SMP_PAIRING_NOT_SUPPORTED = 0x05;
const MAX_AD = 31; // 广播数据上限（Vol 6 Part B §2.3.1.1）
const MAX_PREPARED = 32; // enough for one 512-byte value at the default MTU
const ADV_DELAY_MAX_US = 10_000;
const u16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const PROPERTY = { broadcast: 0x01, read: 0x02, 'write-without-response': 0x04, write: 0x08, notify: 0x10, indicate: 0x20 };
const HEX = /^([0-9a-f]{2})*$/i;

const hexOrNull = (def) => ({ default: def, required: false, nullable: true, type: 'string', parse: (v) => (v === null ? null : String(v).replace(/\s+/g, '').toLowerCase()), check: (v) => v === null || HEX.test(v), hint: 'hexadecimal bytes or null' });
const textParam = (def) => ({ default: def, required: false, nullable: true, type: 'string', parse: (v) => (v === null ? null : String(v)), check: () => true, hint: 'string or null' });
const txPowerParam = { default: null, required: false, nullable: true, type: 'number', min: -127, max: 20, integer: true, parse: (v) => (v === null ? null : Number(v)), check: (v) => v === null || (Number.isInteger(v) && v >= -127 && v <= 20), hint: 'integer dBm -127..20 or null' };
const addressParam = { default: 'c0:de:00:00:00:01', required: false, type: 'string', parse: (v) => String(v).toLowerCase(), check: (v) => MAC.test(v), hint: 'six colon-separated hex octets, most significant first' };

/* 值：text（UTF-8）或 data（base64）二选一；都没给时为空 */
const valueProblem = (o, where) => {
  const problem = attrValueProblem(o);
  return problem ? `${where}: ${problem}` : null;
};

/* GATT 参数 → 规范化的服务表（UUID 规范形式、属性位）；第一个问题作为字符串返回 */
function gattProblem(gatt) {
  if (!Array.isArray(gatt)) return '"gatt" must be an array of services';
  for (const [i, s] of gatt.entries()) {
    const at = `gatt[${i}]`;
    if (!s || typeof s !== 'object' || canonicalUuid(s.uuid ?? '') === null) return `${at}: a service needs a 16-, 32- or 128-bit "uuid"`;
    if (!Array.isArray(s.characteristics ?? [])) return `${at}.characteristics must be an array`;
    for (const [j, c] of (s.characteristics ?? []).entries()) {
      const where = `${at}.characteristics[${j}]`;
      if (!c || typeof c !== 'object' || canonicalUuid(c.uuid ?? '') === null) return `${where}: a characteristic needs a 16-, 32- or 128-bit "uuid"`;
      if (!Array.isArray(c.properties) || !c.properties.length) return `${where}: "properties" must list at least one of ${Object.keys(PROPERTY).join(', ')}`;
      const bad = c.properties.find((p) => PROPERTY[p] === undefined);
      if (bad !== undefined) return `${where}: property ${JSON.stringify(bad)} is not one of ${Object.keys(PROPERTY).join(', ')} (signed writes and extended properties are not modeled)`;
      const v = valueProblem(c, where); if (v) return v;
      for (const [k, d] of (c.descriptors ?? []).entries()) {
        const dw = `${where}.descriptors[${k}]`;
        if (!d || typeof d !== 'object' || canonicalUuid(d.uuid ?? '') === null) return `${dw}: a descriptor needs a "uuid"`;
        if (canonicalUuid(d.uuid) === '2902') return `${dw}: the CCCD (2902) is added automatically for notify / indicate characteristics`;
        if (canonicalUuid(d.uuid) === '2803' || canonicalUuid(d.uuid) === '2800') return `${dw}: ${d.uuid} is a declaration type, not a descriptor`;
        const dv = valueProblem(d, dw); if (dv) return dv;
      }
    }
  }
  return null;
}

/* 属性表（Vol 3 Part G §3）：服务声明 → 每个特征的声明、值、CCCD（有 notify / indicate 时）、声明的描述符；句柄从 1 连续分配 */
const CCCD_VALS = [Buffer.from([0, 0]), Buffer.from([1, 0]), Buffer.from([2, 0]), Buffer.from([3, 0])];
const PRIMARY_UUID_STR = GATT_UUID.PRIMARY.toString(16).padStart(4, '0');
const PRIMARY_UUID_BYTES = uuidBytes(PRIMARY_UUID_STR);
const CHAR_UUID_STR = GATT_UUID.CHARACTERISTIC.toString(16).padStart(4, '0');
const CHAR_UUID_BYTES = uuidBytes(CHAR_UUID_STR);
const CCCD_UUID_STR = GATT_UUID.CCCD.toString(16).padStart(4, '0');
const CCCD_UUID_BYTES = uuidBytes(CCCD_UUID_STR);

function buildTable(gatt) {
  const rows = []; const services = []; let handle = 1;
  for (const s of gatt) {
    const svc = { uuid: canonicalUuid(s.uuid), start: handle, end: handle, characteristics: [] };
    rows.push({ handle: handle++, type: GATT_UUID.PRIMARY, uuidStr: PRIMARY_UUID_STR, uuidBytes: PRIMARY_UUID_BYTES, role: 'service', value: uuidBytes(svc.uuid), service: svc });
    for (const c of s.characteristics ?? []) {
      const bits = c.properties.reduce((acc, p) => acc | PROPERTY[p], 0);
      const chUuid = canonicalUuid(c.uuid);
      const chUuidBytes = uuidBytes(chUuid);
      const ch = { uuid: chUuid, declaration: handle, handle: handle + 1, bits, properties: [...c.properties], value: bytesOf(c), cccd: null, subscribed: { notify: false, indicate: false }, reads: 0, writes: 0, descriptors: [] };
      rows.push({ handle: handle++, type: GATT_UUID.CHARACTERISTIC, uuidStr: CHAR_UUID_STR, uuidBytes: CHAR_UUID_BYTES, role: 'characteristic', value: Buffer.from([bits, ...u16(ch.handle), ...chUuidBytes]), ch });
      rows.push({ handle: handle++, uuid: chUuid, uuidStr: chUuid, uuidBytes: chUuidBytes, role: 'value', ch });
      if (bits & (PROPERTY.notify | PROPERTY.indicate)) { ch.cccd = handle; rows.push({ handle: handle++, type: GATT_UUID.CCCD, uuidStr: CCCD_UUID_STR, uuidBytes: CCCD_UUID_BYTES, role: 'cccd', ch }); }
      for (const d of c.descriptors ?? []) {
        const dUuid = canonicalUuid(d.uuid);
        const desc = { uuid: dUuid, handle, value: bytesOf(d) };
        ch.descriptors.push(desc);
        rows.push({ handle: handle++, uuid: dUuid, uuidStr: dUuid, uuidBytes: uuidBytes(dUuid), role: 'descriptor', ch, desc });
      }
      svc.characteristics.push(ch);
    }
    svc.end = handle - 1;
    services.push(svc);
  }
  return { rows, services };
}

const rowValue = (r) => (r.role === 'value' ? r.ch.value : r.role === 'cccd' ? CCCD_VALS[(r.ch.subscribed.notify ? 1 : 0) | (r.ch.subscribed.indicate ? 2 : 0)] : r.role === 'descriptor' ? r.desc.value : r.value);
const readable = (r) => r.role !== 'value' || Boolean(r.ch.bits & PROPERTY.read);

/* 广播与扫描响应的字节：原样给出的优先，否则按字段编码 */
function advertisingBytes(p) {
  const data = p.advertisingData !== null ? Buffer.from(p.advertisingData, 'hex') : encodeAd({
    flags: p.flags, name: p.nameIn === 'advertising' ? p.name : null, services: p.advertisedServices.map(canonicalUuid), txPower: p.txPower,
    serviceData: p.serviceData.map((s) => ({ uuid: canonicalUuid(s.uuid), data: String(s.data ?? '').toLowerCase() })), manufacturerData: p.manufacturerData,
  });
  const scanResponse = p.scanResponseData !== null ? Buffer.from(p.scanResponseData, 'hex') : encodeAd({ name: p.nameIn === 'scan-response' ? p.name : null });
  return { data, scanResponse };
}

function advertisingProblem(p) {
  if (!Array.isArray(p.advertisedServices) || p.advertisedServices.some((u) => canonicalUuid(u) === null)) return '"advertisedServices" must be an array of 16-, 32- or 128-bit UUIDs';
  if (!Array.isArray(p.serviceData) || p.serviceData.some((s) => !s || canonicalUuid(s.uuid ?? '')?.length !== 4 || !HEX.test(String(s.data ?? '')))) return '"serviceData" must be an array of {uuid: 16-bit UUID, data: hex}';
  if (p.manufacturerData !== null && p.manufacturerData.length < 4) return '"manufacturerData" starts with the 2-byte company identifier (little-endian), e.g. "4c00..." for Apple';
  const { data, scanResponse } = advertisingBytes(p);
  if (data.length > MAX_AD) return `the advertising data is ${data.length} bytes; legacy advertising carries at most ${MAX_AD} (Core Spec Vol 6 Part B §2.3.1.1) — move the name to the scan response (nameIn: "scan-response") or drop fields`;
  if (scanResponse.length > MAX_AD) return `the scan response data is ${scanResponse.length} bytes; at most ${MAX_AD}`;
  return null;
}

/* 动作目标：uuid（特征）或 handle（特征值句柄）二选一，且必须在参数声明的 GATT 表里 */
function targetIn(args, params, want) {
  if ((args.uuid === undefined) === (args.handle === undefined)) return { problem: 'give exactly one of "uuid" (characteristic) or "handle" (its value handle)' };
  const { services } = buildTable(params.gatt);
  const all = services.flatMap((s) => s.characteristics);
  const ch = args.uuid !== undefined ? all.find((c) => c.uuid === canonicalUuid(args.uuid)) : all.find((c) => c.handle === args.handle);
  if (!ch) return { problem: `no characteristic ${args.uuid !== undefined ? JSON.stringify(args.uuid) : `with value handle ${args.handle}`} in this peripheral's "gatt" (characteristics: ${all.map((c) => `${c.uuid}@${c.handle}`).join(', ') || 'none'})` };
  if (want === 'notify' && !(ch.bits & (PROPERTY.notify | PROPERTY.indicate))) return { problem: `characteristic ${ch.uuid} has neither "notify" nor "indicate" in its properties` };
  return { ch };
}
const actionProblem = (want) => (args, params) => targetIn(args, params, want).problem ?? valueProblem(args, want);

const PARAMS = {
  address: addressParam, addressType: oneOf(['public', 'random'], 'random'),
  name: textParam('iterb-peripheral'), nameIn: oneOf(['advertising', 'scan-response'], 'advertising'),
  advertising: flag(true), connectable: flag(true), interval: int(20, 10240, 100), rssi: int(-127, 20, -60),
  flags: { ...int(0, 255, 0x06), nullable: true, parse: (v) => (v === null ? null : Number(v)), check: (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 255), hint: 'AD Flags byte 0..255, or null to omit the field' },
  advertisedServices: any([]), manufacturerData: hexOrNull(null), serviceData: any([]), txPower: txPowerParam,
  advertisingData: hexOrNull(null), scanResponseData: hexOrNull(null),
  gatt: any([]),
};
const SET = {
  name: { ...PARAMS.name, unit: null, description: 'Local name (advertising or scan response, per nameIn).' },
  rssi: { ...PARAMS.rssi, unit: 'dBm', description: 'Received signal strength the firmware sees in its advertising reports.' },
  advertising: { ...PARAMS.advertising, unit: null, description: 'Whether the peripheral is advertising.' },
  connectable: { ...PARAMS.connectable, unit: null, description: 'Connectable (ADV_IND) or not (ADV_SCAN_IND / ADV_NONCONN_IND).' },
  interval: { ...PARAMS.interval, unit: 'ms', description: 'Advertising interval (plus advDelay 0..10 ms).' },
  manufacturerData: { ...PARAMS.manufacturerData, unit: null, description: 'Manufacturer Specific Data (hex, little-endian company identifier first); null removes it.' },
  txPower: { ...PARAMS.txPower, unit: 'dBm', description: 'TX Power Level AD field; null removes it.' },
};

export const blePeripheral = {
  type: 'ble-peripheral', needs: ['ble'], pins: [], params: PARAMS, setParams: SET,
  actions: ['set', 'value', 'notify', 'disconnect'],
  observations: observe({
    object: 'advertising central', boolean: 'connected', number: 'mtu advertisingEvents reported scanResponses connections unmodeled',
    array: 'services attributes reads writes subscriptions notifications log failures',
  }, { mtu: 'bytes' }),
  checkParams: (p) => gattProblem(p.gatt) ?? advertisingProblem(p),
  validate: {
    disconnect: noArgs,
    value: actionProblem('value'), notify: actionProblem('notify'),
    set: (args, params) => advertisingProblem({ ...params, ...Object.fromEntries(Object.entries(args).filter(([k, v]) => Object.hasOwn(SET, k) && v !== undefined)) }),
  },
  create(io) {
    const p = { ...io.params };
    const { rows, services } = buildTable(p.gatt);
    const rowByHandle = (h) => (h >= 1 && h <= rows.length ? rows[h - 1] : undefined);
    const allChars = services.flatMap((s) => s.characteristics);
    const charByUuid = new Map();
    const charByHandle = new Map();
    for (const c of allChars) {
      if (!charByUuid.has(c.uuid)) charByUuid.set(c.uuid, c);
      charByHandle.set(c.handle, c);
    }
    const address = macBytes(p.address); const addressType = p.addressType === 'random' ? 1 : 0;
    let connected = false; let mtu = DEFAULT_MTU; let central = null; let generation = 0; let pendingIndication = null; let prepared = [];
    let advertisingEvents = 0; let reported = 0; let scanResponses = 0; let connections = 0; let unmodeled = 0;
    const reads = []; const writes = []; const subscriptions = []; const notifications = []; const opLog = []; const failures = [];
    /* advDelay（Vol 6 Part B §4.4.2.2.1）：每次广播事件之前 0..10 ms 的伪随机延迟；用以地址为种子的线性同余序列，同一电路每次运行相同 */
    let lcg = address.readUInt32LE(0) ^ 0x9e3779b9;
    const advDelay = () => { lcg = (Math.imul(lcg, 1664525) + 1013904223) >>> 0; return lcg % (ADV_DELAY_MAX_US + 1); };

    const us = () => Math.round(io.nowUs());
    const log = (kind, data) => { opLog.push({ kind, us: us(), ...data }); io.emit(kind, data); io.mark?.(); };
    const gap = (reason, data) => { unmodeled++; log('unmodeled', { reason, ...data }); };
    const link = io.ble().attachPeer({
      onConnected(info) { connected = true; connections++; mtu = DEFAULT_MTU; central = { handle: info.handle, intervalMs: info.intervalSlots * 1.25, latency: info.latency, timeoutMs: info.timeout * 10 }; log('connected', { handle: info.handle }); },
      onLinkDown(reason) { if (!connected) return; down(); log('disconnected', { by: reason }); },
      onAcl(l2cap) {
        const cid = l2cap.readUInt16LE(2); const pdu = l2cap.subarray(4);
        if (cid === ATT_CID) onAtt(pdu);
        else if (cid === SMP_CID && pdu[0] === SMP_PAIRING_REQUEST) { send(SMP_CID, [SMP_PAIRING_FAILED, SMP_PAIRING_NOT_SUPPORTED]); gap('pairing (SMP) is not modeled; the peripheral answered Pairing Not Supported', { cid }); }
      },
    });
    const send = (cid, bytes) => {
      const n = bytes.length;
      const out = Buffer.allocUnsafe(4 + n);
      out.writeUInt16LE(n, 0);
      out.writeUInt16LE(cid, 2);
      if (Buffer.isBuffer(bytes)) bytes.copy(out, 4);
      else for (let i = 0; i < n; i++) out[4 + i] = bytes[i];
      return link.sendAcl(out);
    };
    const sendAtt = (bytes) => send(ATT_CID, bytes);
    const sendAttBuf = (op, buf) => {
      const n = buf.length;
      const out = Buffer.allocUnsafe(5 + n);
      out.writeUInt16LE(1 + n, 0);
      out.writeUInt16LE(ATT_CID, 2);
      out[4] = op;
      buf.copy(out, 5);
      return link.sendAcl(out);
    };
    const sendAttHandleBuf = (op, handle, buf) => {
      const n = buf.length;
      const out = Buffer.allocUnsafe(7 + n);
      out.writeUInt16LE(3 + n, 0);
      out.writeUInt16LE(ATT_CID, 2);
      out[4] = op;
      out.writeUInt16LE(handle, 5);
      buf.copy(out, 7);
      return link.sendAcl(out);
    };
    const sendAttList = (op, extra, list) => {
      let bodyLen = 0;
      for (let i = 0; i < list.length; i++) bodyLen += list[i].length;
      const hdrLen = extra === null ? 1 : 2;
      const out = Buffer.allocUnsafe(4 + hdrLen + bodyLen);
      out.writeUInt16LE(hdrLen + bodyLen, 0);
      out.writeUInt16LE(ATT_CID, 2);
      out[4] = op;
      let off = 5;
      if (extra !== null) out[off++] = extra;
      for (let i = 0; i < list.length; i++) {
        list[i].copy(out, off);
        off += list[i].length;
      }
      return link.sendAcl(out);
    };
    const error = (op, handle, code) => sendAtt([ATT.ERROR, op, handle & 0xff, (handle >> 8) & 0xff, code]);
    /* 链路没了：订阅（CCCD 对未绑定的客户端每条连接重来，Vol 3 Part G §3.3.3.3）、MTU、在途指示与准备写队列都作废 */
    const down = () => {
      connected = false; central = null; mtu = DEFAULT_MTU; pendingIndication = null; prepared = [];
      for (const c of allChars) c.subscribed = { notify: false, indicate: false };
    };

    /* ---------------- 广播 ---------------- */
    let cachedAdv = null;
    let cachedAdvType = null;
    const currentAdv = () => (cachedAdv ??= advertisingBytes(p));
    const advType = () => (cachedAdvType ??= (p.connectable ? 'ADV_IND' : p.scanResponseData !== null || p.nameIn === 'scan-response' ? 'ADV_SCAN_IND' : 'ADV_NONCONN_IND'));
    const advertisingState = () => {
      const { data, scanResponse } = currentAdv();
      return { enabled: p.advertising && !connected, type: advType(), address: p.address, addressType: p.addressType, name: p.name, rssi: p.rssi, intervalMs: p.interval, data: data.toString('hex'), scanResponse: scanResponse.toString('hex') };
    };
    /* 广播事件链：每 interval + advDelay 一次；连接期间（传统广播在连接建立时停止）与关掉广播时不发；generation 让旧的链在参数改变后自己结束 */
    const schedule = () => {
      const mine = ++generation;
      const tick = () => {
        if (mine !== generation || !p.advertising) return;
        if (!connected) {
          advertisingEvents++;
          const { data, scanResponse } = currentAdv();
          const r = link.advertise({ address, addressType, type: advType(), data, scanResponse, rssi: p.rssi });
          if (r.reported) reported++;
          if (r.scanned) scanResponses++;
        }
        io.after(p.interval * 1000 + advDelay(), tick);
      };
      io.after(advDelay(), tick);
    };

    /* ---------------- ATT 服务器 ---------------- */
    const rangeBad = (op, start, end) => { if (start === 0 || start > end) { error(op, start, ATT_ERROR.INVALID_HANDLE); return true; } return false; };
    const recordRead = (r) => {
      if (r.role === 'value') { r.ch.reads++; reads.push({ us: us(), uuid: r.ch.uuid, handle: r.handle }); log('read', { uuid: r.ch.uuid, handle: r.handle }); }
    };
    const recordWrite = (r, withResponse) => {
      const entry = { us: us(), uuid: r.ch.uuid, handle: r.handle, value: r.ch.value.toString('base64'), withResponse };
      writes.push(entry); log('written', { uuid: entry.uuid, handle: entry.handle, value: entry.value, withResponse });
    };
    const writeCccd = (r, value) => {
      const bits = value[0] | (value[1] << 8);
      const notify = Boolean(bits & 1) && Boolean(r.ch.bits & PROPERTY.notify); const indicate = Boolean(bits & 2) && Boolean(r.ch.bits & PROPERTY.indicate);
      r.ch.subscribed = { notify, indicate };
      const entry = { us: us(), uuid: r.ch.uuid, handle: r.ch.handle, cccd: r.handle, notify, indicate };
      subscriptions.push(entry); log('subscribed', { uuid: entry.uuid, handle: entry.handle, cccd: entry.cccd, notify, indicate });
    };
    /* 写入一个属性：返回 ATT 错误码或 0 */
    const write = (r, value, withResponse) => {
      if (r.role === 'cccd') {
        if (value.length !== 2) return ATT_ERROR.INVALID_VALUE_LENGTH;
        writeCccd(r, value); return 0;
      }
      if (r.role !== 'value' || !(r.ch.bits & (withResponse ? PROPERTY.write : PROPERTY['write-without-response']))) return ATT_ERROR.WRITE_NOT_PERMITTED;
      if (value.length > MAX_VALUE) return ATT_ERROR.INVALID_VALUE_LENGTH;
      r.ch.value = Buffer.from(value); r.ch.writes++;
      recordWrite(r, withResponse); return 0;
    };
    const executeWrites = (queue) => {
      const updates = new Map();
      for (const { r, offset, part } of queue) {
        if (!updates.has(r)) updates.set(r, { bytes: Buffer.alloc(MAX_VALUE), length: r.ch.value.length, end: 0, replace: offset === 0 });
        const update = updates.get(r);
        if (update.end === 0) r.ch.value.copy(update.bytes);
        if (offset > update.length) return error(ATT.EXECUTE_REQ, r.handle, ATT_ERROR.INVALID_OFFSET);
        const end = offset + part.length;
        if (end > MAX_VALUE) return error(ATT.EXECUTE_REQ, r.handle, ATT_ERROR.INVALID_VALUE_LENGTH);
        part.copy(update.bytes, offset);
        update.end = Math.max(update.end, end);
        update.length = Math.max(update.length, end);
      }
      for (const [r, { bytes, length, end, replace }] of updates) {
        r.ch.value = bytes.subarray(0, replace ? end : length);
        r.ch.writes++;
      }
      for (const r of updates.keys()) recordWrite(r, true);
      sendAtt([ATT.EXECUTE_RSP]);
    };
    const HANDLERS = {
      [ATT.MTU_REQ]: (q) => { mtu = Math.max(DEFAULT_MTU, Math.min(SERVER_MTU, q.readUInt16LE(1))); sendAtt([ATT.MTU_RSP, ...u16(SERVER_MTU)]); log('mtu', { mtu }); },
      [ATT.INFO_REQ]: (q) => {
        const start = q.readUInt16LE(1); const end = q.readUInt16LE(3);
        if (rangeBad(ATT.INFO_REQ, start, end)) return;
        const lo = start - 1; const hi = end < rows.length ? end : rows.length;
        if (lo >= hi) { error(ATT.INFO_REQ, start, ATT_ERROR.ATTRIBUTE_NOT_FOUND); return; }
        const list = []; const room = mtu - 2; let size = 0; let itemLen = 0;
        for (let i = lo; i < hi; i++) {
          const r = rows[i]; const ub = r.uuidBytes; const len = 2 + ub.length;
          if (itemLen && len !== itemLen) break;
          if (size + len > room) break;
          itemLen = len; size += len;
          const entry = Buffer.allocUnsafe(len);
          entry.writeUInt16LE(r.handle, 0); ub.copy(entry, 2);
          list.push(entry);
        }
        sendAttList(ATT.INFO_RSP, itemLen === 4 ? 1 : 2, list);
      },
      [ATT.FIND_TYPE_REQ]: (q) => {
        const start = q.readUInt16LE(1); const end = q.readUInt16LE(3); const type = q.readUInt16LE(5); const value = q.subarray(7);
        if (rangeBad(ATT.FIND_TYPE_REQ, start, end)) return;
        const lo = start - 1; const hi = end < rows.length ? end : rows.length;
        const list = []; const room = mtu - 1; let size = 0;
        for (let i = lo; i < hi; i++) {
          const r = rows[i];
          if (r.type !== type || !rowValue(r).equals(value)) continue;
          if (size + 4 > room) break;
          size += 4;
          const entry = Buffer.allocUnsafe(4);
          entry.writeUInt16LE(r.handle, 0);
          entry.writeUInt16LE(r.role === 'service' ? r.service.end : r.handle, 2);
          list.push(entry);
        }
        if (!list.length) { error(ATT.FIND_TYPE_REQ, start, ATT_ERROR.ATTRIBUTE_NOT_FOUND); return; }
        sendAttList(ATT.FIND_TYPE_RSP, null, list);
      },
      [ATT.READ_TYPE_REQ]: (q) => {
        const start = q.readUInt16LE(1); const end = q.readUInt16LE(3);
        const want = q.length === 7 ? q.readUInt16LE(5).toString(16).padStart(4, '0') : canonicalUuid(Buffer.from(q.subarray(5)).reverse().toString('hex'));
        if (rangeBad(ATT.READ_TYPE_REQ, start, end)) return;
        const lo = start - 1; const hi = end < rows.length ? end : rows.length;
        const room = Math.min(mtu - 4, 253); const maxBody = mtu - 2;
        const list = []; const matched = []; let size = 0; let itemLen = 0;
        for (let i = lo; i < hi; i++) {
          const r = rows[i];
          if (r.uuidStr !== want) continue;
          if (!readable(r)) {
            if (!list.length) { error(ATT.READ_TYPE_REQ, r.handle, ATT_ERROR.READ_NOT_PERMITTED); return; }
            break;
          }
          const val = rowValue(r);
          const vLen = val.length < room ? val.length : room;
          const len = 2 + vLen;
          if (itemLen && len !== itemLen) break;
          if (size + len > maxBody) break;
          itemLen = len; size += len;
          const entry = Buffer.allocUnsafe(len);
          entry.writeUInt16LE(r.handle, 0);
          if (vLen > 0) val.copy(entry, 2, 0, vLen);
          list.push(entry);
          matched.push(r);
        }
        if (!list.length) { error(ATT.READ_TYPE_REQ, start, ATT_ERROR.ATTRIBUTE_NOT_FOUND); return; }
        for (let i = 0; i < matched.length; i++) recordRead(matched[i]);
        sendAttList(ATT.READ_TYPE_RSP, itemLen, list);
      },
      [ATT.READ_REQ]: (q) => {
        const handle = q.readUInt16LE(1); const r = rowByHandle(handle);
        if (!r) { error(ATT.READ_REQ, handle, ATT_ERROR.INVALID_HANDLE); return; }
        if (!readable(r)) { error(ATT.READ_REQ, r.handle, ATT_ERROR.READ_NOT_PERMITTED); return; }
        recordRead(r);
        sendAttBuf(ATT.READ_RSP, rowValue(r).subarray(0, mtu - 1));
      },
      [ATT.READ_BLOB_REQ]: (q) => {
        const handle = q.readUInt16LE(1); const r = rowByHandle(handle); const offset = q.readUInt16LE(3);
        if (!r) { error(ATT.READ_BLOB_REQ, handle, ATT_ERROR.INVALID_HANDLE); return; }
        if (!readable(r)) { error(ATT.READ_BLOB_REQ, r.handle, ATT_ERROR.READ_NOT_PERMITTED); return; }
        const value = rowValue(r);
        if (offset > value.length) { error(ATT.READ_BLOB_REQ, r.handle, ATT_ERROR.INVALID_OFFSET); return; }
        sendAttBuf(ATT.READ_BLOB_RSP, value.subarray(offset, offset + mtu - 1));
      },
      [ATT.READ_GROUP_REQ]: (q) => {
        const start = q.readUInt16LE(1); const end = q.readUInt16LE(3); const type = q.length === 7 ? q.readUInt16LE(5) : -1;
        if (rangeBad(ATT.READ_GROUP_REQ, start, end)) return;
        if (type !== GATT_UUID.PRIMARY) { error(ATT.READ_GROUP_REQ, start, ATT_ERROR.UNSUPPORTED_GROUP_TYPE); return; }
        const lo = start - 1; const hi = end < rows.length ? end : rows.length;
        const list = []; const room = mtu - 2; let size = 0; let itemLen = 0;
        for (let i = lo; i < hi; i++) {
          const r = rows[i];
          if (r.role !== 'service') continue;
          const len = 4 + r.value.length;
          if (itemLen && len !== itemLen) break;
          if (size + len > room) break;
          itemLen = len; size += len;
          const entry = Buffer.allocUnsafe(len);
          entry.writeUInt16LE(r.handle, 0);
          entry.writeUInt16LE(r.service.end, 2);
          r.value.copy(entry, 4);
          list.push(entry);
        }
        if (!list.length) { error(ATT.READ_GROUP_REQ, start, ATT_ERROR.ATTRIBUTE_NOT_FOUND); return; }
        sendAttList(ATT.READ_GROUP_RSP, itemLen, list);
      },
      [ATT.WRITE_REQ]: (q) => {
        const handle = q.readUInt16LE(1); const r = rowByHandle(handle);
        if (!r) { error(ATT.WRITE_REQ, handle, ATT_ERROR.INVALID_HANDLE); return; }
        const code = write(r, q.subarray(3), true);
        if (code) error(ATT.WRITE_REQ, handle, code); else sendAtt([ATT.WRITE_RSP]);
      },
      /* 写命令没有应答，也不报错（Vol 3 Part F §3.4.5.3）；不允许的写如实不生效 */
      [ATT.WRITE_CMD]: (q) => { const r = rowByHandle(q.readUInt16LE(1)); if (r) write(r, q.subarray(3), false); },
      /* 长写：准备写排队、执行写按顺序落进值（§3.4.6） */
      [ATT.PREPARE_REQ]: (q) => {
        if (q.length < 5 || q.length > mtu) { error(ATT.PREPARE_REQ, 0, ATT_ERROR.INVALID_PDU); return; }
        const handle = q.readUInt16LE(1); const r = rowByHandle(handle);
        if (!r) { error(ATT.PREPARE_REQ, handle, ATT_ERROR.INVALID_HANDLE); return; }
        if (r.role !== 'value' || !(r.ch.bits & PROPERTY.write)) { error(ATT.PREPARE_REQ, handle, ATT_ERROR.WRITE_NOT_PERMITTED); return; }
        if (prepared.length >= MAX_PREPARED) { error(ATT.PREPARE_REQ, handle, ATT_ERROR.PREPARE_QUEUE_FULL); return; }
        prepared.push({ r, offset: q.readUInt16LE(3), part: Buffer.from(q.subarray(5)) });
        sendAttBuf(ATT.PREPARE_RSP, q.subarray(1));
      },
      [ATT.EXECUTE_REQ]: (q) => {
        if (q.length !== 2 || (q[1] !== 0 && q[1] !== 1)) { error(ATT.EXECUTE_REQ, 0, ATT_ERROR.INVALID_PDU); return; }
        const queue = prepared; prepared = [];
        if (q[1] === 1) executeWrites(queue);
        else sendAtt([ATT.EXECUTE_RSP]);
      },
      [ATT.CONFIRM]: () => { pendingIndication = null; },
    };
    const onAtt = (q) => {
      const handler = HANDLERS[q[0]];
      if (handler) { handler(q); return; }
      /* 固件自己的 GATT 服务器发来的通知 / 指示：本设备不是它的客户端，指示照规范确认 */
      if (q[0] === ATT.NOTIFY) return;
      if (q[0] === ATT.INDICATE) { sendAtt([ATT.CONFIRM]); return; }
      const isCommand = Boolean(q[0] & 0x40);
      gap(`ATT opcode 0x${q[0].toString(16).padStart(2, '0')} is not modeled by this GATT server`, { opcode: q[0] });
      if (!isCommand) error(q[0], 0, ATT_ERROR.REQUEST_NOT_SUPPORTED);
    };

    /* ---------------- 场景动作 ---------------- */
    const charFor = (args) => (args.uuid !== undefined ? charByUuid.get(canonicalUuid(args.uuid)) : charByHandle.get(args.handle));
    const notify = (args) => {
      const ch = charFor(args);
      if (args.text !== undefined || args.data !== undefined) ch.value = bytesOf(args);
      const value = ch.value.subarray(0, mtu - 3);
      const base = { uuid: ch.uuid, handle: ch.handle, value: ch.value.toString('base64') };
      const result = (entry) => { notifications.push({ us: us(), ...entry }); log('notified', entry); };
      if (!connected) { result({ ...base, sent: false, via: null, reason: 'not-connected' }); return; }
      if (ch.subscribed.notify) { sendAttHandleBuf(ATT.NOTIFY, ch.handle, value); result({ ...base, sent: true, via: 'notification' }); return; }
      if (ch.subscribed.indicate) {
        /* 同一时刻只能有一个未确认的指示（Vol 3 Part F §3.4.7.2） */
        if (pendingIndication) { result({ ...base, sent: false, via: 'indication', reason: 'indication-pending' }); return; }
        pendingIndication = ch.handle; sendAttHandleBuf(ATT.INDICATE, ch.handle, value); result({ ...base, sent: true, via: 'indication' }); return;
      }
      result({ ...base, sent: false, via: null, reason: 'not-subscribed' });
    };

    const charState = (c) => ({
      uuid: c.uuid, handle: c.handle, declaration: c.declaration, properties: [...c.properties], value: c.value.toString('base64'),
      cccd: c.cccd, subscribed: { ...c.subscribed }, reads: c.reads, writes: c.writes, descriptors: c.descriptors.map((d) => ({ uuid: d.uuid, handle: d.handle, value: d.value.toString('base64') })),
    });
    const attributes = rows.map((r) => ({ handle: r.handle, uuid: r.role === 'service' ? r.service.uuid : r.role === 'characteristic' || r.role === 'value' || r.role === 'cccd' ? (r.role === 'cccd' ? '2902' : r.ch.uuid) : r.desc.uuid,
      role: r.role === 'cccd' ? 'descriptor' : r.role, ...(r.role === 'service' ? { end: r.service.end } : {}), ...(r.role === 'value' ? { properties: r.ch.bits } : {}), ...(r.role === 'cccd' || r.role === 'descriptor' ? { characteristic: r.ch.uuid } : {}) }));

    if (p.advertising) schedule();
    return {
      state: () => ({
        advertising: advertisingState(), connected, central: central && { ...central }, mtu, advertisingEvents, reported, scanResponses, connections, unmodeled,
        services: services.map((s) => ({ uuid: s.uuid, start: s.start, end: s.end, characteristics: s.characteristics.map(charState) })), attributes,
        reads: reads.map((x) => ({ ...x })), writes: writes.map((x) => ({ ...x })), subscriptions: subscriptions.map((x) => ({ ...x })), notifications: notifications.map((x) => ({ ...x })),
        log: opLog.map((x) => ({ ...x })), failures: failures.map((x) => ({ ...x })),
      }),
      /* 掉电：链路消失（固件那边是监督超时），广播停止；再上电从参数重新广播 */
      power: (on) => { if (!on) { link.drop(); if (connected) { down(); log('disconnected', { by: 'power' }); } generation++; } else if (p.advertising) schedule(); },
      actions: {
        set: (args) => {
          const before = p.advertising; const interval = p.interval;
          for (const key of Object.keys(SET)) if (args[key] !== undefined) p[key] = args[key];
          cachedAdv = null; cachedAdvType = null;
          log('advertising', { enabled: p.advertising && !connected });
          if (p.advertising && (!before || interval !== p.interval)) schedule();
          if (!p.advertising) generation++;
        },
        value: (args) => { const ch = charFor(args); ch.value = bytesOf(args); log('value', { uuid: ch.uuid, handle: ch.handle, value: ch.value.toString('base64') }); },
        notify: (args) => notify(args),
        disconnect: () => { if (!connected) { failures.push({ action: 'disconnect', code: 'BLE_NOT_CONNECTED', message: 'no central is connected' }); log('error', failures.at(-1)); return; } link.disconnect(); down(); log('disconnected', { by: 'peripheral' }); },
      },
    };
  },
};
