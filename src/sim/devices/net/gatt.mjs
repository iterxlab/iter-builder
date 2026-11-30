/**
 * [INPUT]: 无依赖；格式依据 Bluetooth Core Specification Vol 3 Part B §2.5.1（UUID）、Part F（ATT）、Part G（GATT）与 Core Specification Supplement Part A（广播数据 AD 类型）。
 * [OUTPUT]: 对外提供 ATT 操作码、错误码、通道与 MTU、属性值编解码、GATT UUID 与广播数据编解码。
 * [POS]: sim/devices/net 的 BLE 公共编解码；ble-central（虚拟手机，ATT 客户端）与 ble-peripheral（虚拟外设，ATT 服务器）共用同一套 UUID 规范化与广播数据格式，两边比较的是同一种形式。
 *        UUID 规范形式：小写；SIG 基 UUID（0000xxxx-0000-1000-8000-00805F9B34FB）缩成 4 位（高 16 位为 0）或 8 位十六进制，其余保留带连字符的 128 位。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export const ATT = {
  ERROR: 0x01, MTU_REQ: 0x02, MTU_RSP: 0x03, INFO_REQ: 0x04, INFO_RSP: 0x05, FIND_TYPE_REQ: 0x06, FIND_TYPE_RSP: 0x07,
  READ_TYPE_REQ: 0x08, READ_TYPE_RSP: 0x09, READ_REQ: 0x0a, READ_RSP: 0x0b, READ_BLOB_REQ: 0x0c, READ_BLOB_RSP: 0x0d,
  READ_GROUP_REQ: 0x10, READ_GROUP_RSP: 0x11, WRITE_REQ: 0x12, WRITE_RSP: 0x13, PREPARE_REQ: 0x16, PREPARE_RSP: 0x17, EXECUTE_REQ: 0x18, EXECUTE_RSP: 0x19,
  NOTIFY: 0x1b, INDICATE: 0x1d, CONFIRM: 0x1e, WRITE_CMD: 0x52,
};
/* Vol 3 Part F §3.4.1.1 表 3.4 */
export const ATT_ERROR = {
  INVALID_HANDLE: 0x01, READ_NOT_PERMITTED: 0x02, WRITE_NOT_PERMITTED: 0x03, INVALID_PDU: 0x04, REQUEST_NOT_SUPPORTED: 0x06, INVALID_OFFSET: 0x07,
  PREPARE_QUEUE_FULL: 0x09, ATTRIBUTE_NOT_FOUND: 0x0a, ATTRIBUTE_NOT_LONG: 0x0b, INVALID_VALUE_LENGTH: 0x0d, UNSUPPORTED_GROUP_TYPE: 0x10,
};
export const GATT_UUID = { PRIMARY: 0x2800, SECONDARY: 0x2801, INCLUDE: 0x2802, CHARACTERISTIC: 0x2803, CCCD: 0x2902 };
export const ATT_CID = 0x0004;
export const ATT_DEFAULT_MTU = 23;
export const ATT_LOCAL_MTU = 247;
export const ATT_MAX_VALUE = 512;

export const attrValueBytes = ({ text, data }) => text !== undefined ? Buffer.from(String(text)) : Buffer.from(String(data ?? ''), 'base64');
export function attrValueProblem(value) {
  if (value.text !== undefined && value.data !== undefined) return 'give "text" or "data" (base64), not both';
  if (value.data !== undefined && !(typeof value.data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(value.data))) return '"data" must be base64';
  if (attrValueBytes(value).length > ATT_MAX_VALUE) return `an attribute value is at most ${ATT_MAX_VALUE} bytes (Core Spec Vol 3 Part F §3.2.9)`;
  return null;
}

/* SIG 基 UUID 的后 96 位（Core Spec Vol 3 Part B §2.5.1）；16/32 位 UUID = 基 UUID 的前 32 位换成它 */
const SIG_BASE_TAIL = '-0000-1000-8000-00805f9b34fb';
const UUID16 = /^[0-9a-f]{4}$/; const UUID32 = /^[0-9a-f]{8}$/;
const UUID128 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/; const UUID128_BARE = /^[0-9a-f]{32}$/;
const shortSig = (head) => (head.startsWith('0000') ? head.slice(4) : head);

/** UUID 规范形式：小写；SIG 基 UUID（含 16/32 位写法）→ 4 位（高 16 位为 0）或 8 位十六进制；其余 → 带连字符的 128 位。不是 UUID 返回 null */
export function canonicalUuid(text) {
  const t = String(text).trim().toLowerCase().replace(/^0x/, '');
  if (UUID16.test(t)) return t;
  if (UUID32.test(t)) return shortSig(t);
  const full = UUID128_BARE.test(t) ? `${t.slice(0, 8)}-${t.slice(8, 12)}-${t.slice(12, 16)}-${t.slice(16, 20)}-${t.slice(20)}` : t;
  if (!UUID128.test(full)) return null;
  return full.endsWith(SIG_BASE_TAIL) ? shortSig(full.slice(0, 8)) : full;
}

/** 线上的 UUID 是小端字节（2、4 或 16 字节）；输出规范形式 */
export function uuidText(bytes) {
  if (bytes.length === 2) return bytes.readUInt16LE(0).toString(16).padStart(4, '0');
  const h = Buffer.from(bytes).reverse().toString('hex');
  return canonicalUuid(h) ?? h;
}

/** 规范形式 → 线上字节：4 位是 16 位 UUID（2 字节）；其余一律展开成 128 位（16 字节）——ATT 只有 16 位与 128 位两种（Vol 3 Part F §3.2.1），32 位 UUID 上线前要展开 */
export function uuidBytes(canonical) {
  if (canonical.length === 4) return Buffer.from([parseInt(canonical.slice(2), 16), parseInt(canonical.slice(0, 2), 16)]);
  const full = canonical.length === 8 ? `${canonical}${SIG_BASE_TAIL}` : canonical;
  return Buffer.from(full.replace(/-/g, ''), 'hex').reverse();
}

/* 广播数据的 AD 类型（Core Specification Supplement Part A §1，Assigned Numbers 2.3） */
export const AD_TYPE = {
  FLAGS: 0x01, UUID16_MORE: 0x02, UUID16: 0x03, UUID32_MORE: 0x04, UUID32: 0x05, UUID128_MORE: 0x06, UUID128: 0x07, NAME_SHORT: 0x08, NAME: 0x09,
  TX_POWER: 0x0a, SERVICE_DATA16: 0x16, MANUFACTURER: 0xff,
};

/** 广播数据 [长度, 类型, 内容]* → {name, services, manufacturerData（hex）, serviceData: [{uuid, data（hex）}], txPower, flags} */
export function parseAd(data) {
  const out = { name: null, services: [], manufacturerData: null, serviceData: [], txPower: null, flags: null };
  for (let at = 0; at < data.length && data[at];) {
    const length = data[at]; const type = data[at + 1]; const value = data.subarray(at + 2, at + 1 + length);
    if (type === AD_TYPE.NAME || type === AD_TYPE.NAME_SHORT) out.name = value.toString();
    if (type === AD_TYPE.UUID16 || type === AD_TYPE.UUID16_MORE) for (let i = 0; i + 2 <= value.length; i += 2) out.services.push(uuidText(value.subarray(i, i + 2)));
    if (type === AD_TYPE.UUID32 || type === AD_TYPE.UUID32_MORE) for (let i = 0; i + 4 <= value.length; i += 4) out.services.push(uuidText(value.subarray(i, i + 4)));
    if (type === AD_TYPE.UUID128 || type === AD_TYPE.UUID128_MORE) for (let i = 0; i + 16 <= value.length; i += 16) out.services.push(uuidText(value.subarray(i, i + 16)));
    if (type === AD_TYPE.MANUFACTURER) out.manufacturerData = value.toString('hex');
    if (type === AD_TYPE.SERVICE_DATA16 && value.length >= 2) out.serviceData.push({ uuid: uuidText(value.subarray(0, 2)), data: value.subarray(2).toString('hex') });
    if (type === AD_TYPE.TX_POWER && value.length === 1) out.txPower = value.readInt8(0);
    if (type === AD_TYPE.FLAGS && value.length >= 1) out.flags = value[0];
    at += length + 1;
  }
  return out;
}

const field = (type, value) => Buffer.concat([Buffer.from([value.length + 1, type]), value]);

/** 按 AD 结构编码：flags、name（Complete Local Name）、services（16 位与 128 位各一条完整列表）、txPower、serviceData、manufacturerData（hex，含小端公司 ID）。 */
export function encodeAd({ flags = null, name = null, services = [], txPower = null, serviceData = [], manufacturerData = null }) {
  const parts = [];
  if (flags !== null) parts.push(field(AD_TYPE.FLAGS, Buffer.from([flags])));
  const short = services.filter((u) => u.length === 4).map(uuidBytes); const long = services.filter((u) => u.length !== 4).map(uuidBytes);
  if (short.length) parts.push(field(AD_TYPE.UUID16, Buffer.concat(short)));
  if (long.length) parts.push(field(AD_TYPE.UUID128, Buffer.concat(long)));
  if (txPower !== null) parts.push(field(AD_TYPE.TX_POWER, Buffer.from([txPower & 0xff])));
  for (const s of serviceData) parts.push(field(AD_TYPE.SERVICE_DATA16, Buffer.concat([uuidBytes(s.uuid), Buffer.from(s.data, 'hex')])));
  if (manufacturerData !== null) parts.push(field(AD_TYPE.MANUFACTURER, Buffer.from(manufacturerData, 'hex')));
  if (name) parts.push(field(AD_TYPE.NAME, Buffer.from(name)));
  return Buffer.concat(parts);
}

/* 设备地址：文本按 Core Spec 惯例最高字节在前（"c0:de:00:00:00:01"），线上是小端（最低字节在前） */
export const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
export const macBytes = (text) => Buffer.from(text.split(':').reverse().map((h) => parseInt(h, 16)));
export const macText = (bytes) => [...bytes].reverse().map((b) => b.toString(16).padStart(2, '0')).join(':');
