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

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const SIG_BASE_LE = [0xfb, 0x34, 0x9b, 0x5f, 0x80, 0x00, 0x00, 0x80, 0x00, 0x10, 0x00, 0x00];
const UUID128_HEX_OFF = [34, 32, 30, 28, 26, 24, 21, 19, 16, 14, 11, 9, 6, 4, 2, 0];
const hexNibble = (c) => (c <= 57 ? c - 48 : c <= 70 ? c - 55 : c - 87);
const hexByte = (s, i) => (hexNibble(s.charCodeAt(i)) << 4) | hexNibble(s.charCodeAt(i + 1));

/** 线上的 UUID 是小端字节（2、4 或 16 字节）；输出规范形式 */
export function uuidText(bytes) {
  const len = bytes.length;
  if (len === 2) return HEX_BYTE[bytes[1]] + HEX_BYTE[bytes[0]];
  if (len === 4) {
    if (bytes[3] === 0 && bytes[2] === 0) return HEX_BYTE[bytes[1]] + HEX_BYTE[bytes[0]];
    return HEX_BYTE[bytes[3]] + HEX_BYTE[bytes[2]] + HEX_BYTE[bytes[1]] + HEX_BYTE[bytes[0]];
  }
  if (len === 16) {
    if (
      bytes[0] === 0xfb && bytes[1] === 0x34 && bytes[2] === 0x9b && bytes[3] === 0x5f
      && bytes[4] === 0x80 && bytes[5] === 0 && bytes[6] === 0 && bytes[7] === 0x80
      && bytes[8] === 0 && bytes[9] === 0x10 && bytes[10] === 0 && bytes[11] === 0
    ) {
      if (bytes[15] === 0 && bytes[14] === 0) return HEX_BYTE[bytes[13]] + HEX_BYTE[bytes[12]];
      return HEX_BYTE[bytes[15]] + HEX_BYTE[bytes[14]] + HEX_BYTE[bytes[13]] + HEX_BYTE[bytes[12]];
    }
    return `${HEX_BYTE[bytes[15]]}${HEX_BYTE[bytes[14]]}${HEX_BYTE[bytes[13]]}${HEX_BYTE[bytes[12]]}-${HEX_BYTE[bytes[11]]}${HEX_BYTE[bytes[10]]}-${HEX_BYTE[bytes[9]]}${HEX_BYTE[bytes[8]]}-${HEX_BYTE[bytes[7]]}${HEX_BYTE[bytes[6]]}-${HEX_BYTE[bytes[5]]}${HEX_BYTE[bytes[4]]}${HEX_BYTE[bytes[3]]}${HEX_BYTE[bytes[2]]}${HEX_BYTE[bytes[1]]}${HEX_BYTE[bytes[0]]}`;
  }
  const h = Buffer.from(bytes).reverse().toString('hex');
  return canonicalUuid(h) ?? h;
}

function writeUuidBytes(out, pos, canonical) {
  const len = canonical.length;
  if (len === 4) {
    out[pos] = hexByte(canonical, 2);
    out[pos + 1] = hexByte(canonical, 0);
    return pos + 2;
  }
  if (len === 8) {
    for (let i = 0; i < 12; i++) out[pos + i] = SIG_BASE_LE[i];
    out[pos + 12] = hexByte(canonical, 6);
    out[pos + 13] = hexByte(canonical, 4);
    out[pos + 14] = hexByte(canonical, 2);
    out[pos + 15] = hexByte(canonical, 0);
    return pos + 16;
  }
  for (let i = 0; i < 16; i++) out[pos + i] = hexByte(canonical, UUID128_HEX_OFF[i]);
  return pos + 16;
}

/** 规范形式 → 线上字节：4 位是 16 位 UUID（2 字节）；其余一律展开成 128 位（16 字节）——ATT 只有 16 位与 128 位两种（Vol 3 Part F §3.2.1），32 位 UUID 上线前要展开 */
export function uuidBytes(canonical) {
  const out = Buffer.allocUnsafe(canonical.length === 4 ? 2 : 16);
  writeUuidBytes(out, 0, canonical);
  return out;
}

/* 广播数据的 AD 类型（Core Specification Supplement Part A §1，Assigned Numbers 2.3） */
export const AD_TYPE = {
  FLAGS: 0x01, UUID16_MORE: 0x02, UUID16: 0x03, UUID32_MORE: 0x04, UUID32: 0x05, UUID128_MORE: 0x06, UUID128: 0x07, NAME_SHORT: 0x08, NAME: 0x09,
  TX_POWER: 0x0a, SERVICE_DATA16: 0x16, MANUFACTURER: 0xff,
};

/** 广播数据 [长度, 类型, 内容]* → {name, services, manufacturerData（hex）, serviceData: [{uuid, data（hex）}], txPower, flags} */
export function parseAd(data) {
  const out = { name: null, services: [], manufacturerData: null, serviceData: [], txPower: null, flags: null };
  const total = data.length;
  for (let at = 0; at < total && data[at];) {
    const length = data[at];
    const type = data[at + 1];
    const valStart = at + 2;
    const valEnd = Math.min(total, at + 1 + length);
    const valLen = valEnd > valStart ? valEnd - valStart : 0;
    switch (type) {
      case AD_TYPE.NAME:
      case AD_TYPE.NAME_SHORT:
        out.name = Buffer.isBuffer(data) ? data.toString('utf8', valStart, valEnd) : Buffer.from(data.subarray(valStart, valEnd)).toString();
        break;
      case AD_TYPE.UUID16:
      case AD_TYPE.UUID16_MORE:
        for (let i = valStart; i + 2 <= valEnd; i += 2) out.services.push(HEX_BYTE[data[i + 1]] + HEX_BYTE[data[i]]);
        break;
      case AD_TYPE.UUID32:
      case AD_TYPE.UUID32_MORE:
        for (let i = valStart; i + 4 <= valEnd; i += 4) out.services.push(uuidText(data.subarray(i, i + 4)));
        break;
      case AD_TYPE.UUID128:
      case AD_TYPE.UUID128_MORE:
        for (let i = valStart; i + 16 <= valEnd; i += 16) out.services.push(uuidText(data.subarray(i, i + 16)));
        break;
      case AD_TYPE.MANUFACTURER:
        out.manufacturerData = Buffer.isBuffer(data) ? data.toString('hex', valStart, valEnd) : Buffer.from(data.subarray(valStart, valEnd)).toString('hex');
        break;
      case AD_TYPE.SERVICE_DATA16:
        if (valLen >= 2) {
          const hex = Buffer.isBuffer(data) ? data.toString('hex', valStart + 2, valEnd) : Buffer.from(data.subarray(valStart + 2, valEnd)).toString('hex');
          out.serviceData.push({ uuid: HEX_BYTE[data[valStart + 1]] + HEX_BYTE[data[valStart]], data: hex });
        }
        break;
      case AD_TYPE.TX_POWER:
        if (valLen === 1) { const b = data[valStart]; out.txPower = b > 127 ? b - 256 : b; }
        break;
      case AD_TYPE.FLAGS:
        if (valLen >= 1) out.flags = data[valStart];
        break;
    }
    at += length + 1;
  }
  return out;
}

/** 按 AD 结构编码：flags、name（Complete Local Name）、services（16 位与 128 位各一条完整列表）、txPower、serviceData、manufacturerData（hex，含小端公司 ID）。 */
export function encodeAd({ flags = null, name = null, services = [], txPower = null, serviceData = [], manufacturerData = null }) {
  let shortCount = 0;
  let longCount = 0;
  for (let i = 0; i < services.length; i++) {
    if (services[i].length === 4) shortCount++;
    else longCount++;
  }
  const mfgLen = manufacturerData !== null ? manufacturerData.length >> 1 : 0;
  const nameLen = name ? Buffer.byteLength(name, 'utf8') : 0;
  let total = 0;
  if (flags !== null) total += 3;
  if (shortCount) total += 2 + shortCount * 2;
  if (longCount) total += 2 + longCount * 16;
  if (txPower !== null) total += 3;
  for (let i = 0; i < serviceData.length; i++) {
    const s = serviceData[i];
    total += 2 + (s.uuid.length === 4 ? 2 : 16) + (s.data.length >> 1);
  }
  if (manufacturerData !== null) total += 2 + mfgLen;
  if (name) total += 2 + nameLen;

  const out = Buffer.allocUnsafe(total);
  let pos = 0;
  if (flags !== null) {
    out[pos++] = 2; out[pos++] = AD_TYPE.FLAGS; out[pos++] = flags;
  }
  if (shortCount) {
    out[pos++] = 1 + shortCount * 2; out[pos++] = AD_TYPE.UUID16;
    for (let i = 0; i < services.length; i++) {
      if (services[i].length === 4) pos = writeUuidBytes(out, pos, services[i]);
    }
  }
  if (longCount) {
    out[pos++] = 1 + longCount * 16; out[pos++] = AD_TYPE.UUID128;
    for (let i = 0; i < services.length; i++) {
      if (services[i].length !== 4) pos = writeUuidBytes(out, pos, services[i]);
    }
  }
  if (txPower !== null) {
    out[pos++] = 2; out[pos++] = AD_TYPE.TX_POWER; out[pos++] = txPower & 0xff;
  }
  for (let i = 0; i < serviceData.length; i++) {
    const s = serviceData[i];
    const uLen = s.uuid.length === 4 ? 2 : 16;
    const dLen = s.data.length >> 1;
    out[pos++] = 1 + uLen + dLen;
    out[pos++] = AD_TYPE.SERVICE_DATA16;
    pos = writeUuidBytes(out, pos, s.uuid);
    if (dLen) { out.write(s.data, pos, dLen, 'hex'); pos += dLen; }
  }
  if (manufacturerData !== null) {
    out[pos++] = 1 + mfgLen; out[pos++] = AD_TYPE.MANUFACTURER;
    if (mfgLen) { out.write(manufacturerData, pos, mfgLen, 'hex'); pos += mfgLen; }
  }
  if (name) {
    out[pos++] = 1 + nameLen; out[pos++] = AD_TYPE.NAME;
    out.write(name, pos, nameLen, 'utf8');
  }
  return out;
}

/* 设备地址：文本按 Core Spec 惯例最高字节在前（"c0:de:00:00:00:01"），线上是小端（最低字节在前） */
export const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
export function macBytes(text) {
  const out = Buffer.allocUnsafe(6);
  out[0] = hexByte(text, 15); out[1] = hexByte(text, 12); out[2] = hexByte(text, 9);
  out[3] = hexByte(text, 6); out[4] = hexByte(text, 3); out[5] = hexByte(text, 0);
  return out;
}
export function macText(bytes) {
  if (bytes.length === 6) {
    return `${HEX_BYTE[bytes[5]]}:${HEX_BYTE[bytes[4]]}:${HEX_BYTE[bytes[3]]}:${HEX_BYTE[bytes[2]]}:${HEX_BYTE[bytes[1]]}:${HEX_BYTE[bytes[0]]}`;
  }
  return [...bytes].reverse().map((b) => HEX_BYTE[b]).join(':');
}
